// server.mjs — OmniOps Backend (OpenAPI parser + registry + approvals/audit + generic LLM planner)
import express from "express"
import cors from "cors"
import axios from "axios"
import 'dotenv/config'
import yaml from "js-yaml"
import OpenAI from "openai"

const app = express()
app.use(cors({ origin: true }))
app.use(express.json({ limit: "10mb" }))

// Optional request log (enable with DEBUG=1)
app.use((req, _res, next) => {
  if (process.env.DEBUG === "1") console.log(req.method, req.url)
  next()
})

// ===== Config =====
const MODEL = process.env.OMNI_MODEL || "gpt-4o-mini"
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })

const MODEL_CANDIDATES = (process.env.OMNI_MODEL || "gpt-4o-mini,gpt-3.5-turbo-16k")
  .split(",").map(s => s.trim()).filter(Boolean)

console.log("[OpenAI] org=%s project=%s models=%s",
  process.env.OPENAI_ORG || "(default)",
  process.env.OPENAI_PROJECT || "(none)",
  MODEL_CANDIDATES.join(", ")
)
app.get("/api/openai/selftest", async (req, res) => {
  const model = req.query.model || MODEL_CANDIDATES[0]
  try {
    const r = await openai.chat.completions.create({
      model,
      messages: [{ role: "user", content: "ping" }]
    })
    return res.json({ ok: true, model, id: r.id })
  } catch (e) {
    return res.status(500).json({
      ok: false,
      model,
      status: e.status,
      message: e?.error?.message || e.message || String(e)
    })
  }
})

// ----- In-memory stores -----
const registry = []               // { id, adapterDraft, createdAt }
const approvals = []              // { id, adapterId, toolName, payload, approverRole, status, createdAt, decidedAt? }
const audit = []                  // { id, ts, kind, details }
const users = {
  current: { id: "u1", name: "You", roles: ["Engineering_Tools", "Repo_Maintainer", "Cloud_Ops_Approver"] }
}

// ----- Utils -----
const makeId = (p = "id") => `${p}_${Date.now()}_${Math.random().toString(36).slice(2,8)}`
const METHODS = ["get","post","put","patch","delete"]

function findAdapter(adapterId) {
  const rec = registry.find(r => r.id === adapterId)
  if (!rec) throw new Error(`Adapter not found: ${adapterId}`)
  return rec.adapterDraft
}

function getTool(adapterDraft, toolName) {
  const t = (adapterDraft.tools || []).find(x => x.name === toolName)
  if (!t) throw new Error(`Tool not found: ${toolName}`)
  return t
}

function readField(obj, path) {
  if (!path || path === "*" || obj == null) return obj
  return path.split(".").reduce((acc, k) => (acc ? acc[k] : undefined), obj)
}

function evalGuard(guard, payload) {
  const val = readField(payload, guard.field)
  if (val === undefined) return null // no opinion if field absent
  const rule = guard.rule || ""
  if (rule.startsWith("regex:")) {
    const pattern = rule.slice("regex:".length)
    const re = new RegExp(pattern)
    const ok = typeof val === "string" ? re.test(val) : false
    return ok ? null : (guard.message || `Value for '${guard.field}' fails ${pattern}`)
  }
  if (rule.startsWith("in:")) {
    // example: in:["dev","staging"]
    try {
      const listJson = rule.slice("in:".length)
      const list = JSON.parse(listJson)
      const ok = Array.isArray(list) && list.includes(val)
      return ok ? null : (guard.message || `Value for '${guard.field}' must be one of ${JSON.stringify(list)}`)
    } catch (e) {
      return `Invalid 'in:' rule for ${guard.field}`
    }
  }
  return null
}

function evaluatePolicy({ adapterDraft, toolName, payload }) {
  const userRoles = users.current.roles || []
  const policy = adapterDraft.policy || {}
  const tool = getTool(adapterDraft, toolName)

  // RBAC
  const needRole = policy.rbacRole
  const rbacOk = !needRole || userRoles.includes(needRole)

  // Param guards
  const guards = (policy.paramGuards || []).filter(g => g.tool === toolName || g.tool === "*" )
  const guardFailures = []
  for (const g of guards) {
    const err = evalGuard(g, payload)
    if (err) guardFailures.push({ field: g.field, message: err })
  }

  // Approvals
  const requiresApproval = !!tool.approvalRequired
  const approverRole = requiresApproval ? (policy.approverRole || "Approver") : null

  return {
    rbacOk,
    guardFailures,
    requiresApproval,
    approverRole,
    allowed: rbacOk && guardFailures.length === 0 && !requiresApproval
  }
}

// ===== Generic schema-driven payload resolver (no hardcoding) =====
function normalizeSchema(schema) {
  if (!schema) return {}
  if (typeof schema === "string") { try { return JSON.parse(schema) } catch {} }
  return schema
}
function getPolicyEnumValues(adapterDraft, field) {
  const guards = adapterDraft?.policy?.paramGuards || []
  for (const g of guards) {
    if (g.field === field && typeof g.rule === "string" && g.rule.startsWith("in:")) {
      try { const arr = JSON.parse(g.rule.slice(3)); if (Array.isArray(arr)) return arr } catch {}
    }
  }
  return null
}
function findKeyValueInText(message, key) {
  const m = message.match(new RegExp(`${key}\\s*[:=]\\s*([^\\s,]+)`, "i"))
  return m?.[1]
}
function enumFromMessage(message, enumList) {
  const lower = message.toLowerCase()
  for (const val of enumList) {
    if (lower.includes(String(val).toLowerCase())) return val
  }
  return undefined
}
function coerceType(value, schemaProp) {
  if (value == null || !schemaProp) return value
  const t = schemaProp.type
  if (t === "integer" || t === "number") {
    const n = Number(value); return Number.isNaN(n) ? value : n
  }
  if (t === "boolean") {
    if (typeof value === "boolean") return value
    if (String(value).toLowerCase() === "true") return true
    if (String(value).toLowerCase() === "false") return false
  }
  return value
}
/**
 * Priority per field:
 *   1) basePayload (from LLM/tool or user JSON)
 *   2) key=value in message (generic)
 *   3) enum mention in message (generic)
 *   4) policy-derived enum list (pick first)
 *   5) schema.default
 *   6) schema.example (optional)
 */
function resolvePayload({ adapterDraft, tool, message, basePayload = {}, allowExampleFallback = true }) {
  const schema = normalizeSchema(tool?.inputSchema)
  const props = schema?.properties || {}
  const required = Array.isArray(schema?.required) ? schema.required : []

  const out = { ...basePayload }
  const missing = []

  for (const key of required) {
    if (out[key] !== undefined) continue
    const p = props[key] || {}

    let v = undefined

    // 1) key=value in message
    v = findKeyValueInText(message, key)

    // 2) enum mention in free text
    if (v == null && Array.isArray(p.enum) && p.enum.length) {
      v = enumFromMessage(message, p.enum)
    }

    // 3) policy-derived allowed values (e.g., env in ["dev","staging"])
    if (v == null) {
      const policyEnum = getPolicyEnumValues(adapterDraft, key)
      if (Array.isArray(policyEnum) && policyEnum.length) v = policyEnum[0]
    }

    // 4) schema.default
    if (v == null && p.default !== undefined) v = p.default

    // 5) schema.example (optional)
    if (v == null && allowExampleFallback && p.example !== undefined) v = p.example

    if (v == null) {
      missing.push(key)
    } else {
      v = coerceType(v, p)
      if (Array.isArray(p.enum) && p.enum.length && !p.enum.includes(v)) {
        const ci = p.enum.find(e => String(e).toLowerCase() === String(v).toLowerCase())
        v = ci ?? v
      }
      out[key] = v
    }
  }

  return { payload: out, missing }
}

// Helper: keys for prompt hint only
function schemaKeys(schema) {
  try {
    const s = normalizeSchema(schema)
    if (s?.type === "object" && s?.properties) {
      return Object.keys(s.properties);
    }
  } catch {}
  return [];
}

// ----- Health -----
app.get("/api/health", (req, res) => res.json({ ok: true, ts: new Date().toISOString() }))

// ----- OpenAPI Parse (supports JSON or YAML, and text responses) -----
app.post("/api/parse-openapi", async (req, res) => {
  try {
    const { url, json } = req.body || {}
    let spec
    if (url) {
      const r = await axios.get(url, { timeout: 20000, responseType: "text" })
      const data = r.data
      if (typeof data === "string") {
        try { spec = JSON.parse(data) } catch {
          try { spec = yaml.load(data) } catch { spec = null }
        }
      } else {
        spec = data
      }
    } else if (json) {
      spec = json
    } else {
      return res.status(400).json({ error: "Provide 'url' or 'json' with an OpenAPI spec" })
    }
    if (!spec || typeof spec !== "object" || !spec.paths) {
      return res.status(400).json({ error: "Invalid OpenAPI spec: missing 'paths'" })
    }
    const endpoints = []
    for (const [path, ops] of Object.entries(spec.paths)) {
      for (const m of METHODS) {
        if (!ops?.[m]) continue
        const op = ops[m]
        const inputSchema = op.requestBody?.content?.["application/json"]?.schema || null
        const responses = op.responses || {}
        const status = Object.keys(responses).find(k => ["200","201","202"].includes(k)) || Object.keys(responses)[0]
        const outputSchema = status ? responses[status]?.content?.["application/json"]?.schema : null
        endpoints.push({
          method: m.toUpperCase(),
          path,
          summary: op.summary || op.operationId || `${m.toUpperCase()} ${path}`,
          operationId: op.operationId || null,
          inputSchema,
          outputSchema
        })
      }
    }
    endpoints.sort((a,b) => a.path.localeCompare(b.path))
    res.json({ info: spec.info || null, endpoints, count: endpoints.length })
  } catch (e) {
    res.status(500).json({ error: "Failed to parse OpenAPI", details: String(e.message || e) })
  }
})

// ----- Registry -----
app.post("/api/publish", (req, res) => {
  const { adapterDraft } = req.body || {}
  if (!adapterDraft || typeof adapterDraft !== "object") {
    return res.status(400).json({ error: "Missing 'adapterDraft' object" })
  }
  const id = makeId("adapter")
  registry.push({ id, adapterDraft, createdAt: new Date().toISOString() })
  audit.push({ id: makeId("audit"), ts: new Date().toISOString(), kind: "publish", details: { adapterId: id, name: adapterDraft.name } })
  res.json({ id })
})

app.get("/api/registry", (req, res) => res.json({ adapters: registry }))

// ----- Dry-run / Execute -----
app.post("/api/dry-run", (req, res) => {
  try {
    const { adapterId, toolName, payload } = req.body || {}
    const adapterDraft = findAdapter(adapterId)
    const evaln = evaluatePolicy({ adapterDraft, toolName, payload })
    res.json({ ok: true, evaluation: evaln })
  } catch (e) {
    res.status(400).json({ error: String(e.message || e) })
  }
})

app.post("/api/execute", (req, res) => {
  try {
    const { adapterId, toolName, payload } = req.body || {}
    const adapterDraft = findAdapter(adapterId)
    const evaln = evaluatePolicy({ adapterDraft, toolName, payload })

    if (!evaln.rbacOk) return res.status(403).json({ error: "RBAC: missing role", role: adapterDraft?.policy?.rbacRole })
    if (evaln.guardFailures.length) return res.status(400).json({ error: "Guard failures", guardFailures: evaln.guardFailures })

    if (evaln.requiresApproval) {
      const approvalId = makeId("approval")
      approvals.push({
        id: approvalId,
        adapterId, toolName, payload,
        approverRole: evaln.approverRole,
        status: "pending",
        createdAt: new Date().toISOString()
      })
      audit.push({ id: makeId("audit"), ts: new Date().toISOString(), kind: "queued_for_approval", details: { approvalId, adapterId, toolName } })
      return res.json({ queuedForApproval: true, approvalId, approverRole: evaln.approverRole })
    }

    // Simulated execution success
    const result = { ok: true, simulated: true, toolName, payload }
    audit.push({ id: makeId("audit"), ts: new Date().toISOString(), kind: "executed", details: { adapterId, toolName } })
    res.json(result)
  } catch (e) {
    res.status(400).json({ error: String(e.message || e) })
  }
})

// ----- Approvals & Audit -----
app.get("/api/approvals", (req, res) => res.json({ approvals }))

app.post("/api/approvals/:id/decision", (req, res) => {
  const { id } = req.params
  const { decision } = req.body || {}
  const a = approvals.find(x => x.id === id)
  if (!a) return res.status(404).json({ error: "Approval not found" })
  if (a.status !== "pending") return res.status(400).json({ error: "Already decided" })
  if (!["approve","deny"].includes(decision)) return res.status(400).json({ error: "Decision must be 'approve' or 'deny'" })

  a.status = decision === "approve" ? "approved" : "denied"
  a.decidedAt = new Date().toISOString()
  audit.push({ id: makeId("audit"), ts: a.decidedAt, kind: decision, details: { approvalId: id, toolName: a.toolName } })

  if (decision === "approve") {
    // simulate execution now
    audit.push({ id: makeId("audit"), ts: new Date().toISOString(), kind: "executed", details: { adapterId: a.adapterId, toolName: a.toolName, fromApproval: true } })
    return res.json({ ok: true, executed: true, simulated: true, toolName: a.toolName })
  }
  res.json({ ok: true, executed: false })
})

app.get("/api/audit", (req, res) => res.json({ audit }))

// ===== Chat (LLM planner using OpenAI with generic payload fill) =====
app.post("/api/chat/llm", async (req, res) => {
  try {
    const { adapterId, message } = req.body || {};
    if (!adapterId || !message) return res.status(400).json({ error: "Provide adapterId and message" });

    const adapterDraft = findAdapter(adapterId);
    const tools = adapterDraft.tools || [];
    if (!tools.length) return res.status(400).json({ error: "Adapter has no tools" });

    const toolNames = tools.map(t => t.name);
    const toolHints = tools.map(t => ({
      name: t.name,
      endpoint: `${t.method} ${t.endpoint}`,
      desc: t.description || "",
      input_keys_hint: schemaKeys(t.inputSchema)
    }));

    const system = [
      "You are OmniOps, an IT/DevOps super chat.",
      "Choose ONE tool and return a JSON payload that includes EVERY required key from that tool's input schema.",
      "Never invent unsafe values. If env is restricted by policy, prefer allowed values."
    ].join(" ");

    const completion = await openai.chat.completions.create({
      model: MODEL,
      messages: [
        { role: "system", content: system },
        { role: "user", content: `User request: ${message}\n\nAvailable tools:\n${JSON.stringify(toolHints, null, 2)}` }
      ],
      tools: [{
        type: "function",
        function: {
          name: "propose_tool_call",
          description: "Pick one tool and produce its payload. Payload must be JSON.",
          parameters: {
            type: "object",
            properties: {
              toolName: { type: "string", enum: toolNames },
              payload: { type: "object", additionalProperties: true },
              reasoning: { type: "string" }
            },
            required: ["toolName", "payload"]
          }
        }
      }],
      tool_choice: { type: "function", function: { name: "propose_tool_call" } }
    });

    const msg = completion.choices[0]?.message;
    if (process.env.DEBUG === "1") {
      console.log("LLM raw message:", JSON.stringify(msg, null, 2))
    }
    const call = msg?.tool_calls?.[0];
    let args = {}
    if (call?.function?.arguments) { try { args = JSON.parse(call.function.arguments) } catch {} }

    const toolName = args.toolName || toolNames[0]
    const tool = getTool(adapterDraft, toolName)

    // Fill from schema/policy/message generically (no hardcoded values)
    const { payload, missing } = resolvePayload({
      adapterDraft,
      tool,
      message,
      basePayload: args.payload || {},
      allowExampleFallback: true
    })

    const evaluation = evaluatePolicy({ adapterDraft, toolName, payload })

    let reply, status = "ready"
    if (missing.length) { status = "needs_input"; reply = `I need values for: ${missing.join(", ")}.` }
    else if (!evaluation.rbacOk) { status = "blocked"; reply = `RBAC: role '${adapterDraft?.policy?.rbacRole}' required to invoke ${toolName}.` }
    else if (evaluation.guardFailures.length) { status = "blocked"; reply = `Guard failure: ` + evaluation.guardFailures.map(g => `${g.field}: ${g.message}`).join("; ") }
    else if (evaluation.requiresApproval) { status = "needs_approval"; reply = `Requires approval (${evaluation.approverRole}). You can Execute to queue approval.` }
    else { reply = `Ready to execute ${toolName}.` }

    res.json({
      status,
      toolName,
      endpoint: `${tool.method} ${tool.endpoint}`,
      payload,
      missing,
      evaluation,
      reply
    });
  } catch (e) {
    console.error("LLM planner error:", e)
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ----- Chat (simple heuristic planner, now uses generic resolver too) -----
function tokenize(s) { return (s || "").toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean) }
function scoreTool(tool, text) {
  const toks = tokenize(text)
  const hay = `${tool.name} ${tool.endpoint} ${tool.description}`.toLowerCase()
  let score = 0
  for (const t of toks) if (hay.includes(t)) score += 1
  if (/create|add|new|open/.test(text)) if (/create|add|post/.test(tool.name + " " + tool.endpoint)) score += 1
  if (/delete|remove|terminate|destroy/.test(text)) if (/delete|remove|terminate/.test(tool.name + " " + tool.endpoint)) score += 1
  if (/merge|approve/.test(text)) if (/merge/.test(tool.name + " " + tool.endpoint)) score += 1
  if (/snapshot/.test(text)) if (/snapshot/.test(tool.name + " " + tool.endpoint)) score += 1
  if (/power on|start/.test(text)) if (/power.*on|start/.test(tool.name + " " + tool.endpoint)) score += 1
  if (/power off|stop/.test(text)) if (/power.*off|stop/.test(tool.name + " " + tool.endpoint)) score += 1
  return score
}
function extractJsonBlock(text) {
  const m = text.match(/```json\s*([\s\S]*?)```/i) || text.match(/```\s*([\s\S]*?)```/i)
  if (m) { try { return JSON.parse(m[1]) } catch { /* ignore */ } }
  const j = text.match(/\{[\s\S]*\}/)
  if (j) { try { return JSON.parse(j[0]) } catch { /* ignore */ } }
  return null
}
function extractPairs(text) {
  const out = {}
  const re = /([a-zA-Z0-9_.-]+)\s*[:=]\s*([^\s,]+)/g
  let m
  while ((m = re.exec(text)) !== null) {
    let v = m[2]
    if (/^\d+$/.test(v)) v = Number(v)
    else if (v === "true" || v === "false") v = v === "true"
    out[m[1]] = v
  }
  const env = (text.match(/\b(dev|staging|prod(uction)?)\b/i) || [])[1]
  if (env) out.env = env.toLowerCase().startsWith("prod") ? "prod" : env.toLowerCase()
  return out
}

app.post("/api/chat", (req, res) => {
  try {
    const { adapterId, message } = req.body || {}
    if (!adapterId || !message) return res.status(400).json({ error: "Provide adapterId and message" })
    const adapterDraft = findAdapter(adapterId)
    const tools = adapterDraft.tools || []
    if (!tools.length) return res.status(400).json({ error: "Adapter has no tools" })

    if (/^\/tools\b/i.test(message) || /list tools/i.test(message)) {
      return res.json({ reply: `Tools: ${tools.map(t => t.name).join(", ")}`, tools })
    }

    const scored = tools.map(t => ({ t, s: scoreTool(t, message) })).sort((a,b)=>b.s-a.s)
    const best = scored[0]
    if (!best || best.s === 0) {
      return res.json({ reply: "I couldn't confidently pick a tool. Try mentioning a tool name or include a JSON block with parameters.", tools })
    }

    const json = extractJsonBlock(message)
    const kv = extractPairs(message)
    // Fill generically using schema & policy
    const { payload, missing } = resolvePayload({
      adapterDraft,
      tool: best.t,
      message,
      basePayload: (json || kv || {}),
      allowExampleFallback: true
    })

    const evaluation = evaluatePolicy({ adapterDraft, toolName: best.t.name, payload })

    let reply, status = "ready"
    if (missing.length) { status = "needs_input"; reply = `I need values for: ${missing.join(", ")}.` }
    else if (!evaluation.rbacOk) { status = "blocked"; reply = `RBAC: you need role '${adapterDraft?.policy?.rbacRole}' to call ${best.t.name}.` }
    else if (evaluation.guardFailures.length) { status = "blocked"; reply = `Guard failed for ${best.t.name}: ` + evaluation.guardFailures.map(g => `${g.field}: ${g.message}`).join("; ") }
    else if (evaluation.requiresApproval) { status = "needs_approval"; reply = `This action requires approval (${evaluation.approverRole}). You can 'Execute' to queue an approval.` }
    else { reply = `Ready to execute ${best.t.name}.` }

    res.json({
      status,
      toolName: best.t.name,
      endpoint: `${best.t.method} ${best.t.endpoint}`,
      payload,
      missing,
      evaluation,
      reply
    })
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) })
  }
})

// ----- Start -----
const PORT = process.env.PORT || 3001
app.listen(PORT, () => console.log(`Backend on http://localhost:${PORT}`))

import { useMemo, useState } from "react"
import "./index.css"
import { parseOpenAPI, publishAdapter, getRegistry, type Endpoint, dryRun, execute, listApprovals, decideApproval, getAudit, chatPlan,chatPlanLLM } from "./lib/api"


type Tool = {
  name: string
  description: string
  endpoint: string
  method: string
  inputSchema?: any
  outputSchema?: any
  approvalRequired?: boolean
}

export default function App() {
  // fetch & list
  const [url, setUrl] = useState("https://petstore3.swagger.io/api/v3/openapi.json")
  const [status, setStatus] = useState("")
  const [endpoints, setEndpoints] = useState<Endpoint[]>([])
  const [adapterName, setAdapterName] = useState("sample-mcp")
  const [authType, setAuthType] = useState<"none" | "apiKey" | "bearer" | "oauth2">("none")
  const [filter, setFilter] = useState("")
  const [useLLM, setUseLLM] = useState(true);

  type ChatMsg = { role: "user" | "assistant"; content: string; meta?: any }
const [chat, setChat] = useState<ChatMsg[]>([
  { role: "assistant", content: "Hi! Tell me what you want to do. Try: 'provision a medium VM in dev owner=alice' or paste a JSON payload in ```json```." }
])
const [chatInput, setChatInput] = useState("")
const [plannedCall, setPlannedCall] = useState<{ toolName?: string; payload?: any; evaluation?: any; endpoint?: string } | null>(null)

  // Policy editor state
type ParamGuard = { tool: string; field: string; rule: string; message?: string }
const [rbacRole, setRbacRole] = useState("Engineering_Tools")
const [approverRole, setApproverRole] = useState("Cloud_Ops_Approver")
const [paramGuards, setParamGuards] = useState<ParamGuard[]>([
  { tool: "*", field: "env", rule: 'in:["dev","staging"]', message: "env must be dev/staging" },
])

function addGuardRow(g?: Partial<ParamGuard>) {
  setParamGuards(prev => [...prev, { tool: g?.tool ?? "*", field: g?.field ?? "", rule: g?.rule ?? "", message: g?.message }])
}
function removeGuardRow(i: number) {
  setParamGuards(prev => prev.filter((_, idx) => idx !== i))
}





  const filtered = useMemo(
    () => endpoints.filter(e => `${e.method} ${e.path}`.toLowerCase().includes(filter.toLowerCase())),
    [endpoints, filter]
  )

  // select endpoints
  const [selected, setSelected] = useState<Record<string, boolean>>({})
  function epKey(e: Endpoint) { return `${e.method} ${e.path}` }
  function toggle(e: Endpoint) {
    const key = epKey(e)
    setSelected(prev => ({ ...prev, [key]: !prev[key] }))
  }

  async function handleFetch() {
    try {
      setStatus("Fetching…")
      const res = await parseOpenAPI(url)
      setEndpoints(res.endpoints)
      setSelected({})
      setTools([])
      setStatus(`Found ${res.count} endpoints`)
    } catch (e: any) {
      setStatus(`Error: ${e.message || String(e)}`)
      setEndpoints([]); setSelected({}); setTools([])
    }
  }

  // tools
  const [tools, setTools] = useState<Tool[]>([])
  function toToolName(method: string, path: string) {
    const m = method.toLowerCase()
    const R = (rx: RegExp) => rx.test(path)
    if (m === "post" && R(/^\/repos\/\{owner\}\/\{repo\}\/issues$/)) return "create_issue"
    if (m === "post" && R(/^\/repos\/\{owner\}\/\{repo\}\/issues\/\{issue_number\}\/comments$/)) return "comment_issue"
    if (m === "post" && R(/^\/repos\/\{owner\}\/\{repo\}\/pulls$/)) return "create_pull_request"
    if (m === "put"  && R(/^\/repos\/\{owner\}\/\{repo\}\/pulls\/\{pull_number\}\/merge$/)) return "merge_pull_request"
    if (m === "post" && R(/^\/repos\/\{owner\}\/\{repo\}\/actions\/workflows\/\{workflow_id_or_file\}\/dispatches$/)) return "dispatch_workflow"
    if (m === "post" && R(/^\/repos\/\{owner\}\/\{repo\}\/pulls\/\{pull_number\}\/requested_reviewers$/)) return "add_reviewer"
    const base = path.replace(/[{}]/g, "").replace(/\//g, "_").replace(/__+/g, "_").replace(/^_+|_+$/g, "").toLowerCase()
    return `${m}_${base || "root"}`
  }
  function generateTools() {
    const chosen = endpoints.filter(e => selected[epKey(e)])
    const t = chosen.map(e => ({
      name: toToolName(e.method, e.path),
      description: e.summary || `${e.method} ${e.path}`,
      endpoint: e.path,
      method: e.method,
      inputSchema: e.inputSchema ?? { type: "object" },
      outputSchema: e.outputSchema ?? { type: "object" },
      approvalRequired: false
    }))
    setTools(t)
    setStatus(`Generated ${t.length} tools`)
  }

  // publish
  const [lastAdapterId, setLastAdapterId] = useState<string>("")
  async function handlePublish() {
    try {
      setStatus("Publishing…")
      const adapterDraft = {
        name: adapterName,
        openapiUrl: url,
        auth: { type: authType },
        tools,
        policy: { rbacRole, approverRole, paramGuards },
        version: "0.1.0",
      }
      const res = await publishAdapter(adapterDraft)
      setLastAdapterId(res.id)
      setStatus(`Published ✅ id=${res.id}`)
    } catch (e: any) {
      setStatus(`Publish error: ${e.message || String(e)}`)
    }
  }

  const selectedCount = useMemo(() => Object.values(selected).filter(Boolean).length, [selected])

  // test & approvals
  const [testTool, setTestTool] = useState<string>("")
  const [testPayload, setTestPayload] = useState<string>('{\n  "env": "dev"\n}')
  const [testOutput, setTestOutput] = useState<any>(null)
  const [approvalList, setApprovalList] = useState<any[]>([])
  const [auditList, setAuditList] = useState<any[]>([])

  async function doDryRun() {
    if (!lastAdapterId || !testTool) return
    try {
      const res = await dryRun(lastAdapterId, testTool, JSON.parse(testPayload || "{}"))
      setTestOutput(res)
      setStatus("Dry-run complete")
    } catch (e: any) {
      setTestOutput({ error: e.message || String(e) })
    }
  }
  async function doExecute() {
    if (!lastAdapterId || !testTool) return
    try {
      const res = await execute(lastAdapterId, testTool, JSON.parse(testPayload || "{}"))
      setTestOutput(res)
      setStatus(res.queuedForApproval ? "Queued for approval" : "Executed (simulated)")
    } catch (e: any) {
      setTestOutput({ error: e.message || String(e) })
    }
  }
  async function refreshApprovals() {
    const r = await listApprovals(); setApprovalList(r.approvals)
  }
  async function actApproval(id: string, decision: "approve"|"deny") {
    await decideApproval(id, decision)
    await refreshApprovals()
    const a = await getAudit(); setAuditList(a.audit)
  }
  async function refreshAudit() {
    const a = await getAudit(); setAuditList(a.audit)
  }

  return (
    <div style={{ padding: 24, fontFamily: "system-ui, Arial, sans-serif", maxWidth: 1100, margin: "0 auto" }}>
      <h1 style={{ fontSize: 22, fontWeight: 700 }}>Integration Studio — Minimal Wizard</h1>

      {/* Step 1 */}
      <section style={{ marginTop: 16, padding: 16, border: "1px solid #e5e7eb", borderRadius: 8 }}>
        <h2 style={{ fontSize: 18, fontWeight: 600 }}>Step 1 — Import OpenAPI</h2>
        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <input style={{ flex: 1, padding: 8 }} value={url} onChange={e => setUrl(e.target.value)} />
          <button onClick={handleFetch} style={{ padding: "8px 14px" }}>Fetch</button>
        </div>
        <div style={{ marginTop: 8, color: "#555" }}>{status}</div>
      </section>

      {/* Step 2 */}
      <section style={{ marginTop: 16, padding: 16, border: "1px solid #e5e7eb", borderRadius: 8 }}>
        <h2 style={{ fontSize: 18, fontWeight: 600 }}>Step 2 — Select endpoints ({selectedCount} selected)</h2>
        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <input style={{ flex: 1, padding: 8 }} placeholder="Filter by path or method (e.g., /repos or POST)" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </div>
        <div style={{ marginTop: 8, maxHeight: 220, overflow: "auto", border: "1px solid #eee", borderRadius: 6 }}>
          {filtered.slice(0, 300).map((e, i) => (
            <label key={i} style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 10px", borderBottom: "1px solid #f3f4f6" }}>
              <input type="checkbox" checked={!!selected[epKey(e)]} onChange={() => toggle(e)} />
              <code style={{ fontSize: 12, background: "#f6f8fa", padding: "2px 6px", borderRadius: 4 }}>
                {e.method} {e.path}
              </code>
              <span style={{ fontSize: 12, color: "#6b7280" }}>{e.summary}</span>
            </label>
          ))}
        </div>
        <button onClick={generateTools} style={{ marginTop: 8, padding: "8px 14px" }} disabled={selectedCount === 0}>
          Generate tools
        </button>
      </section>

      {/* Step 3 — Review & require-approval toggles */}
      <section style={{ marginTop: 16, padding: 16, border: "1px solid #e5e7eb", borderRadius: 8 }}>
        <h2 style={{ fontSize: 18, fontWeight: 600 }}>Step 3 — Review tools ({tools.length})</h2>
        <div style={{ marginTop: 8, maxHeight: 260, overflow: "auto", border: "1px solid #eee", borderRadius: 6 }}>
          {tools.map((t, i) => (
            <div key={i} style={{ display: "grid", gridTemplateColumns: "1fr 2fr auto", gap: 8, padding: "8px 12px", borderBottom: "1px solid #f3f4f6" }}>
              <code style={{ fontSize: 12 }}>{t.name}</code>
              <div style={{ fontSize: 12, color: "#6b7280" }}>{t.method} {t.endpoint} — {t.description}</div>
              <label style={{ fontSize: 12 }}>
                <input type="checkbox" checked={!!t.approvalRequired}
                  onChange={(e) => setTools(prev => prev.map((x, idx) => idx === i ? { ...x, approvalRequired: e.target.checked } : x))} />
                {" "}requires approval
              </label>
            </div>
          ))}
        </div>
      </section>

      {/* Step 3.5 — Policies & Approvals */}
<section style={{ marginTop: 16, padding: 16, border: "1px solid #e5e7eb", borderRadius: 8 }}>
  <h2 style={{ fontSize: 18, fontWeight: 600 }}>Step 3.5 — Policies & Approvals</h2>

  <div style={{ display: "flex", gap: 12, alignItems: "center", marginTop: 8 }}>
    <label style={{ width: 160 }}>RBAC role (can invoke)</label>
    <input style={{ flex: 1, padding: 8 }} value={rbacRole} onChange={e => setRbacRole(e.target.value)} />
  </div>

  <div style={{ display: "flex", gap: 12, alignItems: "center", marginTop: 8 }}>
    <label style={{ width: 160 }}>Approver role (sensitive)</label>
    <input style={{ flex: 1, padding: 8 }} value={approverRole} onChange={e => setApproverRole(e.target.value)} />
  </div>

  <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
    <button onClick={() => addGuardRow({ tool: "*", field: "env", rule: 'in:["dev","staging"]', message: "env must be dev/staging" })}>
      + Add guard (env in dev/staging)
    </button>
    <button onClick={() => addGuardRow({ tool: "*", field: "owner", rule: "regex:^[a-z0-9_.-]{2,32}$", message: "owner must be slug" })}>
      + Add guard (owner regex)
    </button>
    <button onClick={() => addGuardRow()}>
      + Add empty guard
    </button>
  </div>

  <div style={{ marginTop: 8, border: "1px solid #eee", borderRadius: 6, padding: 8, maxHeight: 260, overflow: "auto" }}>
    {paramGuards.length === 0 && (
      <div style={{ fontSize: 12, color: "#6b7280" }}>No guards yet — add some to constrain parameters.</div>
    )}
    {paramGuards.map((g, idx) => (
      <div key={idx} style={{ display: "grid", gridTemplateColumns: "1fr 1fr 2fr 2fr auto", gap: 8, marginBottom: 8 }}>
        <input placeholder="tool (e.g., * or merge_pull_request)" value={g.tool}
          onChange={e => setParamGuards(prev => prev.map((x, i) => i === idx ? { ...x, tool: e.target.value } : x))} />
        <input placeholder="field (e.g., env, owner, payload.repo)" value={g.field}
          onChange={e => setParamGuards(prev => prev.map((x, i) => i === idx ? { ...x, field: e.target.value } : x))} />
        <input placeholder='rule (e.g., regex:^APP-| in:["dev","staging"])' value={g.rule}
          onChange={e => setParamGuards(prev => prev.map((x, i) => i === idx ? { ...x, rule: e.target.value } : x))} />
        <input placeholder="message (optional)" value={g.message || ""}
          onChange={e => setParamGuards(prev => prev.map((x, i) => i === idx ? { ...x, message: e.target.value } : x))} />
        <button onClick={() => removeGuardRow(idx)}>Remove</button>
      </div>
    ))}
  </div>
</section>


      {/* Step 4 — Publish */}
      <section style={{ marginTop: 16, padding: 16, border: "1px solid #e5e7eb", borderRadius: 8 }}>
        <h2 style={{ fontSize: 18, fontWeight: 600 }}>Step 4 — Publish</h2>
        <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
          <label style={{ width: 120 }}>Adapter name</label>
          <input style={{ flex: 1, padding: 8 }} value={adapterName} onChange={e => setAdapterName(e.target.value)} />
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
          <label style={{ width: 120 }}>Auth type</label>
          <select value={authType} onChange={e => setAuthType(e.target.value as any)} style={{ padding: 8 }}>
            <option value="none">none</option>
            <option value="apiKey">apiKey</option>
            <option value="bearer">bearer</option>
            <option value="oauth2">oauth2</option>
          </select>
        </div>
        <div style={{ marginTop: 10 }}>
          <button onClick={handlePublish} style={{ padding: "8px 14px" }} disabled={tools.length === 0}>
            Publish to registry
          </button>
        </div>
      </section>

      {/* Step 5 — Test & Approvals */}
      <section style={{ marginTop: 16, padding: 16, border: "1px solid #e5e7eb", borderRadius: 8 }}>
        <h2 style={{ fontSize: 18, fontWeight: 600 }}>Step 5 — Test & Approvals</h2>
        <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
          <label style={{ width: 120 }}>Adapter ID</label>
          <input style={{ flex: 1, padding: 8 }} value={lastAdapterId} readOnly placeholder="Publish first to get an ID" />
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
          <label style={{ width: 120 }}>Tool</label>
          <select value={testTool} onChange={e => setTestTool(e.target.value)} style={{ padding: 8 }}>
            <option value="" disabled>Select a tool</option>
            {tools.map(t => <option key={t.name} value={t.name}>{t.name}</option>)}
          </select>
        </div>
        <div style={{ marginTop: 8 }}>
          <label style={{ fontSize: 12, color: "#6b7280" }}>JSON payload</label>
          <textarea style={{ width: "100%", height: 140, padding: 8, fontFamily: "monospace", fontSize: 12 }}
            value={testPayload} onChange={e => setTestPayload(e.target.value)} />
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <button onClick={doDryRun} style={{ padding: "8px 14px" }} disabled={!lastAdapterId || !testTool}>Dry-run</button>
          <button onClick={doExecute} style={{ padding: "8px 14px" }} disabled={!lastAdapterId || !testTool}>Execute</button>
        </div>
        <pre style={{ marginTop: 8, background: "#f6f8fa", padding: 12, borderRadius: 8, maxHeight: 220, overflow: "auto", fontSize: 12 }}>
          {JSON.stringify(testOutput, null, 2)}
        </pre>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginTop: 8 }}>
          <div style={{ border: "1px solid #eee", borderRadius: 6, padding: 8 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <h3 style={{ fontSize: 14, fontWeight: 600 }}>Approvals</h3>
              <button onClick={refreshApprovals} style={{ padding: "6px 10px" }}>Refresh</button>
            </div>
            <div style={{ maxHeight: 220, overflow: "auto", marginTop: 6 }}>
              {approvalList.map(a => (
                <div key={a.id} style={{ borderBottom: "1px solid #f3f4f6", padding: "6px 0", fontSize: 12 }}>
                  <div><b>{a.toolName}</b> — {a.status} {a.approverRole ? `(needs ${a.approverRole})` : ""}</div>
                  <div style={{ color: "#6b7280" }}>id={a.id}</div>
                  {a.status === "pending" && (
                    <div style={{ marginTop: 4, display: "flex", gap: 6 }}>
                      <button onClick={() => actApproval(a.id, "approve")} style={{ padding: "4px 8px" }}>Approve</button>
                      <button onClick={() => actApproval(a.id, "deny")} style={{ padding: "4px 8px" }}>Deny</button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div style={{ border: "1px solid #eee", borderRadius: 6, padding: 8 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <h3 style={{ fontSize: 14, fontWeight: 600 }}>Audit</h3>
              <button onClick={refreshAudit} style={{ padding: "6px 10px" }}>Refresh</button>
            </div>
            <pre style={{ marginTop: 6, background: "#f6f8fa", padding: 8, borderRadius: 6, maxHeight: 220, overflow: "auto", fontSize: 12 }}>
              {JSON.stringify(auditList.slice(-50), null, 2)}
            </pre>
          </div>
        </div>
      </section>

      {/* Registry viewer (unchanged) */}
      <section style={{ marginTop: 16, padding: 16, border: "1px solid #e5e7eb", borderRadius: 8 }}>
        <h2 style={{ fontSize: 18, fontWeight: 600 }}>Registry</h2>
        <div style={{ marginTop: 8 }}>
          <button
            onClick={async () => {
              const r = await getRegistry()
              console.log(r)
              alert(`${r.adapters.length} adapter(s) in registry`)
            }}
            style={{ padding: "8px 14px" }}
          >
            Refresh registry (console)
          </button>
        </div>
      </section>

      {/* Step 6 — Chat Playground */}
<section style={{ marginTop: 16, padding: 16, border: "1px solid #e5e7eb", borderRadius: 8 }}>
<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
  <h2 style={{ fontSize: 18, fontWeight: 600 }}>Step 6 — Chat Playground</h2>
  <label style={{ fontSize: 12, marginLeft: 8 }}>
    <input type="checkbox" checked={useLLM} onChange={e => setUseLLM(e.target.checked)} />
    {" "}Use LLM planner
  </label>
</div>


  <div style={{ border: "1px solid #eee", borderRadius: 6, padding: 8, height: 260, overflow: "auto", marginTop: 8, background: "#fafafa" }}>
    {chat.map((m, i) => (
      <div key={i} style={{ margin: "6px 0" }}>
        <b>{m.role === "user" ? "You" : "Assistant"}: </b>
        <span>{m.content}</span>
        {m.meta?.toolName && (
          <div style={{ fontSize: 12, color: "#6b7280", marginTop: 4 }}>
            Proposed: <code>{m.meta.toolName}</code> — <code>{m.meta.endpoint}</code>
          </div>
        )}
      </div>
    ))}
  </div>

  <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
    <input
      style={{ flex: 1, padding: 8 }}
      placeholder="Type a request… (you can include JSON or key=value pairs)"
      value={chatInput}
      onChange={e => setChatInput(e.target.value)}
      onKeyDown={e => { if (e.key === "Enter") (async () => {
        if (!lastAdapterId || !chatInput.trim()) return
        const userMsg = chatInput
        setChatInput("")
        setChat(prev => [...prev, { role: "user", content: userMsg }])

        try {
          const plan = useLLM
  ? await chatPlanLLM(lastAdapterId, userMsg)
  : await chatPlan(lastAdapterId, userMsg);

          setPlannedCall(plan)
          setChat(prev => [...prev, { role: "assistant", content: plan.reply, meta: { toolName: plan.toolName, endpoint: plan.endpoint } }])
        } catch (err: any) {
          setChat(prev => [...prev, { role: "assistant", content: `Error: ${err.message || String(err)}` }])
        }
      })() }}
    />
    <button onClick={async () => {
      if (!lastAdapterId || !chatInput.trim()) return
      const userMsg = chatInput
      setChatInput("")
      setChat(prev => [...prev, { role: "user", content: userMsg }])

      try {
        const plan = useLLM
  ? await chatPlanLLM(lastAdapterId, userMsg)
  : await chatPlan(lastAdapterId, userMsg);

        setPlannedCall(plan)
        setChat(prev => [...prev, { role: "assistant", content: plan.reply, meta: { toolName: plan.toolName, endpoint: plan.endpoint } }])
      } catch (err: any) {
        setChat(prev => [...prev, { role: "assistant", content: `Error: ${err.message || String(err)}` }])
      }
    }} style={{ padding: "8px 14px" }}>Send</button>
  </div>

  {plannedCall?.toolName && (
    <div style={{ marginTop: 8, border: "1px solid #eee", borderRadius: 6, padding: 8 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div>
          <div style={{ fontWeight: 600, fontSize: 14 }}>Proposed tool call</div>
          <div style={{ fontSize: 12, color: "#6b7280" }}>
            {plannedCall.endpoint}
          </div>
        </div>
        <div>
          <button onClick={async () => {
            try {
              const res = await execute(lastAdapterId, plannedCall.toolName!, plannedCall.payload || {})
              setChat(prev => [...prev, { role: "assistant", content: res.queuedForApproval ? `Queued for approval (${plannedCall.evaluation?.approverRole})` : `Executed (simulated) ✓` }])
            } catch (e: any) {
              setChat(prev => [...prev, { role: "assistant", content: `Execute error: ${e.message || String(e)}` }])
            }
          }} style={{ padding: "6px 10px" }}>Execute</button>
        </div>
      </div>
      <div style={{ marginTop: 6 }}>
        <div style={{ fontSize: 12, color: "#6b7280" }}>Payload</div>
        <textarea
          style={{ width: "100%", height: 120, padding: 8, fontFamily: "monospace", fontSize: 12 }}
          value={JSON.stringify(plannedCall.payload || {}, null, 2)}
          onChange={e => {
            try {
              const obj = JSON.parse(e.target.value)
              setPlannedCall(prev => prev ? { ...prev, payload: obj } : prev)
            } catch { /* ignore invalid JSON while typing */ }
          }}
        />
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 6 }}>
        <pre style={{ background: "#f6f8fa", padding: 8, borderRadius: 6, maxHeight: 160, overflow: "auto", fontSize: 12 }}>
          {JSON.stringify(plannedCall.evaluation, null, 2)}
        </pre>
        <div style={{ fontSize: 12, color: "#6b7280" }}>
          Tip: Include JSON in your prompt using a fenced code block, e.g.\n
          <code>{`\`\`\`json
{"env":"dev","owner":"alice"}
\`\`\``}</code>
        </div>
      </div>
    </div>
  )}
</section>
    </div>
  )
}

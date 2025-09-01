export async function parseOpenAPI(url: string) {
  const r = await fetch("http://localhost:3001/api/parse-openapi", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  })
  if (!r.ok) throw new Error(await r.text())
  return r.json() as Promise<{ info: any; endpoints: Endpoint[]; count: number }>
}

export async function publishAdapter(adapterDraft: any) {
  const r = await fetch("http://localhost:3001/api/publish", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ adapterDraft }),
  })
  if (!r.ok) throw new Error(await r.text())
  return r.json() as Promise<{ id: string }>
}

// Types used by parseOpenAPI result
export type Endpoint = {
  method: string
  path: string
  summary?: string
  operationId?: string
  inputSchema?: any
  outputSchema?: any
}


export async function getRegistry() {
  const r = await fetch("http://localhost:3001/api/registry")
  if (!r.ok) throw new Error(await r.text())
  return r.json() as Promise<{
    adapters: { id: string; adapterDraft: any; createdAt: string }[]
  }>
}


export async function dryRun(adapterId: string, toolName: string, payload: any) {
  const r = await fetch("http://localhost:3001/api/dry-run", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ adapterId, toolName, payload })
  })
  if (!r.ok) throw new Error(await r.text())
  return r.json() as Promise<{ ok: boolean; evaluation: any }>
}

export async function execute(adapterId: string, toolName: string, payload: any) {
  const r = await fetch("http://localhost:3001/api/execute", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ adapterId, toolName, payload })
  })
  if (!r.ok) throw new Error(await r.text())
  return r.json() as Promise<any>
}

export async function listApprovals() {
  const r = await fetch("http://localhost:3001/api/approvals")
  if (!r.ok) throw new Error(await r.text())
  return r.json() as Promise<{ approvals: any[] }>
}

export async function decideApproval(id: string, decision: "approve"|"deny") {
  const r = await fetch(`http://localhost:3001/api/approvals/${id}/decision`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ decision })
  })
  if (!r.ok) throw new Error(await r.text())
  return r.json()
}

export async function getAudit() {
  const r = await fetch("http://localhost:3001/api/audit")
  if (!r.ok) throw new Error(await r.text())
  return r.json() as Promise<{ audit: any[] }>
}

export async function chatPlan(adapterId: string, message: string) {
  const r = await fetch("http://localhost:3001/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ adapterId, message })
  })
  if (!r.ok) throw new Error(await r.text())
  return r.json() as Promise<{
    toolName?: string
    endpoint?: string
    payload?: any
    evaluation?: any
    reply: string
    tools?: any[]
  }>
}

export async function chatPlanLLM(adapterId: string, message: string) {
  const r = await fetch("http://localhost:3001/api/chat/llm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ adapterId, message })
  });
  if (!r.ok) throw new Error(await r.text());
  return r.json() as Promise<{
    toolName?: string;
    endpoint?: string;
    payload?: any;
    evaluation?: any;
    reply: string;
  }>;
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

const TOKEN_STORAGE_KEY = "northstar_v3_support_token";

const PAGES = [
  { id: "overview", label: "Overview" },
  { id: "chat", label: "Support chat" },
  { id: "agents", label: "Agent workspace" },
];

const SPECIALIST_AGENTS = [
  { key: "order_agent", id: "order", intent: "order", label: "Order specialist" },
  { key: "product_agent", id: "product", intent: "product", label: "Product specialist" },
  { key: "returns_agent", id: "returns", intent: "returns", label: "Returns specialist" },
  { key: "loyalty_agent", id: "loyalty", intent: "loyalty", label: "Loyalty specialist" },
  { key: "policy_agent", id: "policy", intent: "policy", label: "Store policy specialist" },
];

const AGENT_EXAMPLES = {
  order: "Where is my latest order?",
  product: "Show me wireless headphones",
  returns: "How do I return a damaged item?",
  loyalty: "How many rewards points do I have?",
  policy: "How long does standard shipping take?",
};

const QUICK_PROMPTS = [
  { label: "Latest order status", text: "Can you check my latest order?" },
  { label: "Order #1 lookup", text: "Where is order #1?" },
  { label: "Wireless headphones", text: "Do you have wireless headphones in stock?" },
  { label: "Return policy (RAG)", text: "How do I return a damaged item?" },
  { label: "Loyalty rewards", text: "How many loyalty points do I have?" },
  { label: "Shipping policy (RAG)", text: "How long does standard shipping take?" },
];

const DEMO_ACCOUNTS = [
  { role: "Customer", email: "demo@retail.test", password: "Demo123!" },
  { role: "Admin", email: "admin@retail.test", password: "Admin123!" },
];

const INTENT_LABELS = {
  order: "Order",
  product: "Product",
  returns: "Returns",
  loyalty: "Loyalty",
  policy: "Policy",
};

function formatTime(isoString) {
  if (!isoString) return "";
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function getPipelinePercent(completedAgents, isStreaming) {
  if (completedAgents.includes("response_agent")) return 100;
  if (SPECIALIST_AGENTS.some((agent) => completedAgents.includes(agent.key))) return 67;
  if (completedAgents.includes("intent_agent")) return 33;
  return isStreaming ? 10 : 0;
}

async function parseErrorDetail(response, fallback) {
  try {
    const data = await response.json();
    if (typeof data?.detail === "string" && data.detail.trim()) {
      return data.detail;
    }
    if (Array.isArray(data?.detail) && data.detail[0]?.msg) {
      return data.detail[0].msg;
    }
  } catch {
    // Ignore non-JSON error payloads.
  }
  return fallback;
}

function parseSseFrames(rawChunk, bufferRef) {
  const normalized = (bufferRef.current + rawChunk).replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  bufferRef.current = blocks.pop() ?? "";
  return blocks;
}

function extractSsePayloads(frameBlock) {
  const payloads = [];
  for (const line of frameBlock.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const rawJson = line.slice(6).trim();
    if (!rawJson) continue;
    payloads.push(JSON.parse(rawJson));
  }
  return payloads;
}

function SourceList({ sources }) {
  if (!Array.isArray(sources) || sources.length === 0) return null;
  return (
    <div className="sources-row" aria-label="Retrieved sources">
      {sources.map((src, idx) => (
        <span key={`${src.type}-${src.id}-${idx}`} className="source-chip">
          <strong>{src.title || src.type}</strong>
          {typeof src.score === "number" && (
            <span className="source-score">{src.score.toFixed(2)}</span>
          )}
        </span>
      ))}
    </div>
  );
}

export default function App() {
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_STORAGE_KEY) || "");
  const [user, setUser] = useState(null);
  const [sessionStatus, setSessionStatus] = useState(() =>
    localStorage.getItem(TOKEN_STORAGE_KEY) ? "checking" : "anonymous"
  );
  const [sessionError, setSessionError] = useState("");

  const [health, setHealth] = useState(null);
  const [healthError, setHealthError] = useState("");

  const [email, setEmail] = useState("demo@retail.test");
  const [password, setPassword] = useState("Demo123!");
  const [authError, setAuthError] = useState("");
  const [loggingIn, setLoggingIn] = useState(false);

  const [activePage, setActivePage] = useState("chat");

  const [sessions, setSessions] = useState([]);
  const [activeSessionId, setActiveSessionId] = useState("");
  const [messages, setMessages] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const [draft, setDraft] = useState("");
  const [chatError, setChatError] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);

  const [pipeline, setPipeline] = useState({
    intent: "",
    completedAgents: [],
    activeQuestion: "",
    lastMode: "",
  });

  const [agentsList, setAgentsList] = useState([]);
  const [selectedAgent, setSelectedAgent] = useState("policy");
  const [agentQuestion, setAgentQuestion] = useState(AGENT_EXAMPLES.policy);
  const [agentRunning, setAgentRunning] = useState(false);
  const [agentError, setAgentError] = useState("");
  const [agentResult, setAgentResult] = useState(null);

  const messagesEndRef = useRef(null);

  const progressPercent = useMemo(
    () => getPipelinePercent(pipeline.completedAgents, isStreaming),
    [pipeline.completedAgents, isStreaming]
  );

  const routedSpecialist = useMemo(() => {
    if (!pipeline.intent) return null;
    return SPECIALIST_AGENTS.find((item) => item.intent === pipeline.intent) || SPECIALIST_AGENTS[4];
  }, [pipeline.intent]);

  const activeSession = useMemo(
    () => sessions.find((item) => item.session_id === activeSessionId) || null,
    [sessions, activeSessionId]
  );

  const fetchHealth = useCallback(async () => {
    try {
      const response = await fetch("/api/health");
      if (!response.ok) {
        throw new Error(`Status ${response.status}`);
      }
      const data = await response.json();
      setHealth(data);
      setHealthError("");
    } catch {
      setHealthError("Backend unreachable");
    }
  }, []);

  useEffect(() => {
    fetchHealth();
  }, [fetchHealth]);

  const clearSession = useCallback((reason = "") => {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    setToken("");
    setUser(null);
    setSessionStatus("anonymous");
    setSessionError("");
    setSessions([]);
    setActiveSessionId("");
    setMessages([]);
    setAgentsList([]);
    setAgentResult(null);
    setPipeline({ intent: "", completedAgents: [], activeQuestion: "", lastMode: "" });
    setChatError("");
    if (reason) {
      setAuthError(reason);
    }
  }, []);

  const loadSessionMessages = useCallback(
    async (sessionId, authToken = token) => {
      if (!sessionId || !authToken) {
        setMessages([]);
        return;
      }
      setHistoryLoading(true);
      try {
        const response = await fetch(`/api/chat/sessions/${sessionId}/messages`, {
          headers: { Authorization: `Bearer ${authToken}` },
        });
        if (response.status === 401) {
          clearSession("Your session expired. Please sign in again.");
          return;
        }
        if (!response.ok) {
          const detail = await parseErrorDetail(response, "Unable to load conversation messages.");
          setChatError(detail);
          return;
        }
        const data = await response.json();
        setMessages(Array.isArray(data.messages) ? data.messages : []);
      } catch {
        setChatError("Could not load conversation messages.");
      } finally {
        setHistoryLoading(false);
      }
    },
    [token, clearSession]
  );

  const refreshSessions = useCallback(
    async (authToken = token, preferredSessionId = "") => {
      if (!authToken) return [];
      const response = await fetch("/api/chat/sessions", {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (response.status === 401) {
        throw new Error("UNAUTHORIZED");
      }
      if (!response.ok) {
        throw new Error("Failed to load conversations.");
      }
      const data = await response.json();
      const loaded = Array.isArray(data.sessions) ? data.sessions : [];
      setSessions(loaded);
      const nextId =
        preferredSessionId && loaded.some((s) => s.session_id === preferredSessionId)
          ? preferredSessionId
          : loaded[0]?.session_id || "";
      setActiveSessionId(nextId);
      return loaded;
    },
    [token]
  );

  const bootstrapWorkspace = useCallback(
    async (authToken) => {
      if (!authToken) {
        setSessionStatus("anonymous");
        return;
      }
      setSessionStatus((prev) => (prev === "authenticated" ? "authenticated" : "checking"));
      setSessionError("");
      try {
        const meResponse = await fetch("/api/auth/me", {
          headers: { Authorization: `Bearer ${authToken}` },
        });
        if (meResponse.status === 401) {
          clearSession("Your session expired. Please sign in again.");
          return;
        }
        if (!meResponse.ok) {
          throw new Error(`Session check failed (${meResponse.status}).`);
        }
        const meData = await meResponse.json();

        const [sessionsResp, agentsResp] = await Promise.all([
          fetch("/api/chat/sessions", {
            headers: { Authorization: `Bearer ${authToken}` },
          }),
          fetch("/api/agents", {
            headers: { Authorization: `Bearer ${authToken}` },
          }),
        ]);

        if (sessionsResp.status === 401 || agentsResp.status === 401) {
          clearSession("Your session expired. Please sign in again.");
          return;
        }
        if (!sessionsResp.ok || !agentsResp.ok) {
          throw new Error("Unable to load workspace data from the support API.");
        }

        const sessionsData = await sessionsResp.json();
        const agentsData = await agentsResp.json();
        const loadedSessions = Array.isArray(sessionsData.sessions) ? sessionsData.sessions : [];

        setUser(meData);
        setSessions(loadedSessions);
        setAgentsList(Array.isArray(agentsData.agents) ? agentsData.agents : []);
        const initialSessionId = loadedSessions[0]?.session_id || "";
        setActiveSessionId(initialSessionId);
        setSessionStatus("authenticated");

        if (initialSessionId) {
          await loadSessionMessages(initialSessionId, authToken);
        } else {
          setMessages([]);
        }
      } catch (error) {
        setSessionStatus("error");
        setSessionError(
          error instanceof Error
            ? error.message
            : "Could not verify your session with the support API."
        );
      }
    },
    [clearSession, loadSessionMessages]
  );

  useEffect(() => {
    if (!token) {
      setSessionStatus("anonymous");
      return;
    }
    bootstrapWorkspace(token);
  }, [token, bootstrapWorkspace]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, isStreaming]);

  async function handleLogin(event) {
    event.preventDefault();
    const trimmedEmail = email.trim();
    if (!trimmedEmail || !password) {
      setAuthError("Please enter both email and password.");
      return;
    }

    setLoggingIn(true);
    setAuthError("");
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: trimmedEmail, password }),
      });
      if (!response.ok) {
        const detail = await parseErrorDetail(response, "Unable to sign in.");
        setAuthError(detail);
        return;
      }
      const data = await response.json();
      localStorage.setItem(TOKEN_STORAGE_KEY, data.access_token);
      setUser(data.user);
      setSessionStatus("checking");
      setToken(data.access_token);
    } catch {
      setAuthError("Could not reach the support server. Ensure FastAPI is running.");
    } finally {
      setLoggingIn(false);
    }
  }

  async function handleCreateSession() {
    if (isStreaming) return;
    setChatError("");
    try {
      const response = await fetch("/api/chat/sessions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ title: "New conversation" }),
      });
      if (response.status === 401) {
        clearSession("Your session expired. Please sign in again.");
        return;
      }
      if (!response.ok) {
        const detail = await parseErrorDetail(response, "Could not create conversation.");
        setChatError(detail);
        return;
      }
      const created = await response.json();
      setSessions((prev) => [created, ...prev]);
      setActiveSessionId(created.session_id);
      setMessages([]);
      setActivePage("chat");
    } catch {
      setChatError("Could not create a new conversation.");
    }
  }

  async function handleSelectSession(sessionId) {
    if (isStreaming) return;
    setChatError("");
    setActiveSessionId(sessionId);
    setActivePage("chat");
    await loadSessionMessages(sessionId);
  }

  async function handleDeleteSession(event, sessionId) {
    event.stopPropagation();
    if (isStreaming) return;
    setChatError("");
    try {
      const response = await fetch(`/api/chat/sessions/${sessionId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (response.status === 401) {
        clearSession("Your session expired. Please sign in again.");
        return;
      }
      if (!response.ok) {
        const detail = await parseErrorDetail(response, "Could not delete conversation.");
        setChatError(detail);
        return;
      }
      const remaining = sessions.filter((item) => item.session_id !== sessionId);
      setSessions(remaining);
      if (activeSessionId === sessionId) {
        const nextId = remaining[0]?.session_id || "";
        setActiveSessionId(nextId);
        if (nextId) {
          await loadSessionMessages(nextId);
        } else {
          setMessages([]);
        }
      }
    } catch {
      setChatError("Could not delete conversation.");
    }
  }

  async function submitQuestion(rawText) {
    const question = rawText.trim();
    if (!question || isStreaming) return;
    if (question.length > 2000) {
      setChatError("Messages must be 2,000 characters or fewer.");
      return;
    }

    setActivePage("chat");
    setChatError("");
    setDraft("");
    setIsStreaming(true);
    setPipeline({
      intent: "",
      completedAgents: [],
      activeQuestion: question,
      lastMode: "",
    });

    const bufferRef = { current: "" };
    let receivedAnswer = false;
    let resolvedSessionId = activeSessionId;

    try {
      const body = activeSessionId
        ? { message: question, session_id: activeSessionId }
        : { message: question };

      const response = await fetch("/api/chat/stream", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });

      if (response.status === 401) {
        clearSession("Your session expired. Please sign in again.");
        return;
      }
      if (!response.ok) {
        const detail = await parseErrorDetail(response, "Unable to send your question.");
        setChatError(detail);
        setDraft(question);
        return;
      }
      if (!response.body) {
        throw new Error("Streaming response is unavailable.");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();

      const processBlock = (block) => {
        for (const payload of extractSsePayloads(block)) {
          if (payload.type === "progress") {
            setPipeline((prev) => ({
              ...prev,
              intent: payload.intent || prev.intent,
              completedAgents: prev.completedAgents.includes(payload.agent)
                ? prev.completedAgents
                : [...prev.completedAgents, payload.agent],
            }));
          } else if (payload.type === "answer") {
            receivedAnswer = true;
            if (payload.session_id) {
              resolvedSessionId = payload.session_id;
            }
            setPipeline((prev) => ({
              ...prev,
              intent: payload.intent || prev.intent,
              lastMode: payload.llm_mode || "",
            }));
            setMessages((prev) => [
              ...prev,
              {
                question,
                answer: payload.answer,
                intent: payload.intent,
                agent: payload.agent,
                sources: payload.sources,
                llm_mode: payload.llm_mode,
                created_at: new Date().toISOString(),
              },
            ]);
          } else if (payload.type === "error") {
            setChatError(payload.detail || "The assistant returned an error.");
          }
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        for (const block of parseSseFrames(text, bufferRef)) {
          processBlock(block);
        }
      }

      for (const block of parseSseFrames(`${decoder.decode()}\n\n`, bufferRef)) {
        if (block.trim()) {
          processBlock(block);
        }
      }

      if (!receivedAnswer) {
        setChatError((existing) => existing || "Stream ended before an answer was received.");
      } else {
        await refreshSessions(token, resolvedSessionId);
      }
    } catch (error) {
      if (error instanceof Error && error.message === "UNAUTHORIZED") {
        clearSession("Your session expired. Please sign in again.");
      } else {
        setChatError(error instanceof Error ? error.message : "Failed to stream support response.");
      }
    } finally {
      setIsStreaming(false);
    }
  }

  async function handleRunAgent(event) {
    event.preventDefault();
    const question = agentQuestion.trim();
    if (!question || agentRunning) return;
    if (question.length > 2000) {
      setAgentError("Questions must be 2,000 characters or fewer.");
      return;
    }

    setAgentRunning(true);
    setAgentError("");
    try {
      const response = await fetch(`/api/agents/${selectedAgent}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ question }),
      });
      if (response.status === 401) {
        clearSession("Your session expired. Please sign in again.");
        return;
      }
      if (!response.ok) {
        const detail = await parseErrorDetail(response, "Specialist request failed.");
        setAgentError(detail);
        return;
      }
      const data = await response.json();
      setAgentResult(data);
    } catch {
      setAgentError("Could not reach the specialist endpoint.");
    } finally {
      setAgentRunning(false);
    }
  }

  function handleFormSubmit(event) {
    event.preventDefault();
    submitQuestion(draft);
  }

  function handleComposerKeyDown(event) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submitQuestion(draft);
    }
  }

  if (sessionStatus === "checking") {
    return (
      <main className="auth-shell">
        <section className="auth-card">
          <div className="auth-header">
            <div className="brand-mark" aria-hidden="true">N</div>
            <div>
              <h1>Northstar Customer Care</h1>
              <p className="muted">Validating your support workspace session…</p>
            </div>
          </div>
        </section>
      </main>
    );
  }

  if (sessionStatus === "error") {
    return (
      <main className="auth-shell">
        <section className="auth-card">
          <div className="auth-header">
            <div className="brand-mark" aria-hidden="true">N</div>
            <div>
              <h1>Workspace unavailable</h1>
              <p className="muted">We kept your session token instead of returning to sign-in.</p>
            </div>
          </div>
          <div className="alert-error" role="alert">
            {sessionError || "Unable to connect to the support server."}
          </div>
          <div className="recovery-actions">
            <button
              type="button"
              className="btn-primary"
              onClick={() => {
                fetchHealth();
                bootstrapWorkspace(token);
              }}
            >
              Retry connection
            </button>
            <button type="button" className="btn-ghost" onClick={() => clearSession("")}>
              Sign in with another account
            </button>
          </div>
        </section>
      </main>
    );
  }

  if (sessionStatus !== "authenticated" || !user) {
    return (
      <main className="auth-shell">
        <section className="auth-card">
          <div className="auth-header">
            <div className="brand-mark" aria-hidden="true">N</div>
            <div>
              <h1>Northstar Customer Care</h1>
              <p className="muted">Sign in to open Overview, Support chat, and Agent workspace.</p>
            </div>
          </div>

          <div className="status-strip">
            {health ? (
              <>
                <span className="pill pill-accent">
                  {health.llm_mode === "gemini"
                    ? `Gemini (${health.gemini_model})`
                    : "Local demo mode"}
                </span>
                <span className="pill">
                  {health.data?.products ?? 0} products · {health.data?.orders ?? 0} orders
                </span>
              </>
            ) : (
              <span className="pill pill-warn">
                {healthError || "Connecting to support API…"}
              </span>
            )}
          </div>

          <form className="auth-form" onSubmit={handleLogin}>
            <label className="field">
              <span>Email</span>
              <input
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="demo@retail.test"
                required
              />
            </label>

            <label className="field">
              <span>Password</span>
              <input
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter your password"
                required
              />
            </label>

            {authError && <div className="alert-error" role="alert">{authError}</div>}

            <button className="btn-primary" type="submit" disabled={loggingIn}>
              {loggingIn ? "Signing in…" : "Sign in"}
            </button>
          </form>

          <div className="demo-accounts">
            <p className="demo-heading">Demo accounts</p>
            <div className="demo-grid">
              {DEMO_ACCOUNTS.map((account) => (
                <button
                  key={account.email}
                  type="button"
                  className="demo-chip"
                  onClick={() => {
                    setEmail(account.email);
                    setPassword(account.password);
                    setAuthError("");
                  }}
                >
                  <strong>{account.role}</strong>
                  <span>{account.email}</span>
                </button>
              ))}
            </div>
          </div>
        </section>
      </main>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-brand">
          <div className="brand-mark small" aria-hidden="true">N</div>
          <div>
            <strong>Northstar</strong>
            <span className="topbar-subtitle">Customer care · Version 3</span>
          </div>
        </div>

        <nav className="page-tabs" aria-label="Workspace pages">
          {PAGES.map((page) => (
            <button
              key={page.id}
              type="button"
              className={`page-tab ${activePage === page.id ? "active" : ""}`}
              onClick={() => setActivePage(page.id)}
            >
              {page.label}
            </button>
          ))}
        </nav>

        <div className="topbar-meta">
          {health && (
            <span className="pill pill-accent">
              {health.llm_mode === "gemini"
                ? `Gemini · ${health.gemini_model}`
                : "Local demo"}
            </span>
          )}
          <span className="pill">{user.email} ({user.role})</span>
          <button type="button" className="btn-ghost" onClick={() => clearSession("")}>
            Sign out
          </button>
        </div>
      </header>

      <div className="workspace">
        <aside className="sidebar">
          <section className="panel">
            <div className="panel-head">
              <h2>Conversations</h2>
              <button
                type="button"
                className="btn-mini"
                disabled={isStreaming}
                onClick={handleCreateSession}
              >
                + New
              </button>
            </div>

            {sessions.length === 0 ? (
              <p className="muted small-copy">No saved conversations yet. Start a chat or click + New.</p>
            ) : (
              <ul className="session-list">
                {sessions.map((item) => {
                  const isActive = item.session_id === activeSessionId;
                  return (
                    <li key={item.session_id} className={`session-item ${isActive ? "active" : ""}`}>
                      <button
                        type="button"
                        className="session-select"
                        onClick={() => handleSelectSession(item.session_id)}
                      >
                        <span className="session-title">{item.title}</span>
                        <small>{formatTime(item.updated_at)}</small>
                      </button>
                      <button
                        type="button"
                        className="session-delete"
                        title="Delete conversation"
                        aria-label={`Delete ${item.title}`}
                        onClick={(e) => handleDeleteSession(e, item.session_id)}
                      >
                        ×
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {activePage === "chat" && (
            <>
              <section className="panel">
                <div className="panel-head">
                  <h2>LangGraph pipeline</h2>
                  <span className="progress-value">{progressPercent}%</span>
                </div>

                <div
                  className="progress-track"
                  role="progressbar"
                  aria-valuenow={progressPercent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div className="progress-fill" style={{ width: `${progressPercent}%` }} />
                </div>

                <ol className="pipeline-steps">
                  <li
                    className={
                      pipeline.completedAgents.includes("intent_agent")
                        ? "step done"
                        : isStreaming
                          ? "step active"
                          : "step"
                    }
                  >
                    <span className="step-dot" />
                    <div>
                      <strong>1. Intent router</strong>
                      <small>
                        {pipeline.intent
                          ? `Routed to ${INTENT_LABELS[pipeline.intent] || pipeline.intent}`
                          : "Classifies customer question"}
                      </small>
                    </div>
                  </li>

                  <li
                    className={
                      routedSpecialist && pipeline.completedAgents.includes(routedSpecialist.key)
                        ? "step done"
                        : pipeline.completedAgents.includes("intent_agent") && isStreaming
                          ? "step active"
                          : "step"
                    }
                  >
                    <span className="step-dot" />
                    <div>
                      <strong>2. {routedSpecialist ? routedSpecialist.label : "Specialist agent"}</strong>
                      <small>
                        {routedSpecialist
                          ? "Reads SQLite / TF-IDF policy context"
                          : "Order, product, returns, loyalty, or policy"}
                      </small>
                    </div>
                  </li>

                  <li
                    className={
                      pipeline.completedAgents.includes("response_agent")
                        ? "step done"
                        : routedSpecialist &&
                            pipeline.completedAgents.includes(routedSpecialist.key) &&
                            isStreaming
                          ? "step active"
                          : "step"
                    }
                  >
                    <span className="step-dot" />
                    <div>
                      <strong>3. Response writer</strong>
                      <small>
                        {pipeline.lastMode
                          ? `Mode: ${pipeline.lastMode}`
                          : "Formats grounded answer"}
                      </small>
                    </div>
                  </li>
                </ol>
              </section>

              <section className="panel">
                <h2>Quick questions</h2>
                <div className="prompt-list">
                  {QUICK_PROMPTS.map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      className="prompt-btn"
                      disabled={isStreaming}
                      onClick={() => submitQuestion(item.text)}
                    >
                      <span>{item.label}</span>
                      <small>{item.text}</small>
                    </button>
                  ))}
                </div>
              </section>
            </>
          )}
        </aside>

        {activePage === "overview" && (
          <main className="content-panel">
            <section className="panel hero-panel">
              <div className="hero-top">
                <div>
                  <h1>Northstar Support Workspace</h1>
                  <p className="muted">
                    Seven-node LangGraph router backed by SQLite retail records, per-user
                    conversation sessions, and local TF-IDF policy retrieval.
                  </p>
                </div>
                <div className="hero-actions">
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => setActivePage("chat")}
                  >
                    Open Support chat
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => setActivePage("agents")}
                  >
                    Open Agent workspace
                  </button>
                </div>
              </div>
            </section>

            {health?.data && (
              <section className="panel">
                <h2>Store dataset & runtime status</h2>
                <div className="overview-metrics">
                  <div className="metric-card">
                    <span>Customers</span>
                    <strong>{health.data.customers.toLocaleString()}</strong>
                  </div>
                  <div className="metric-card">
                    <span>Products</span>
                    <strong>{health.data.products.toLocaleString()}</strong>
                  </div>
                  <div className="metric-card">
                    <span>Orders</span>
                    <strong>{health.data.orders.toLocaleString()}</strong>
                  </div>
                  <div className="metric-card">
                    <span>Order items</span>
                    <strong>{health.data.order_items.toLocaleString()}</strong>
                  </div>
                  <div className="metric-card">
                    <span>Response mode</span>
                    <strong>
                      {health.llm_mode === "gemini" ? `Gemini (${health.gemini_model})` : "local-demo"}
                    </strong>
                  </div>
                  <div className="metric-card">
                    <span>Saved sessions</span>
                    <strong>{sessions.length}</strong>
                  </div>
                </div>
              </section>
            )}

            <section className="panel">
              <h2>Specialist endpoints</h2>
              <div className="agent-cards">
                {(agentsList.length > 0
                  ? agentsList
                  : SPECIALIST_AGENTS.map((a) => ({
                      id: a.id,
                      name: a.label,
                      endpoint: `/agents/${a.id}`,
                    }))
                ).map((agent) => (
                  <div key={agent.id} className="agent-card">
                    <div>
                      <strong>{agent.name}</strong>
                      <code>{agent.endpoint}</code>
                    </div>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => {
                        setSelectedAgent(agent.id);
                        setAgentQuestion(AGENT_EXAMPLES[agent.id] || "");
                        setAgentResult(null);
                        setAgentError("");
                        setActivePage("agents");
                      }}
                    >
                      Test agent
                    </button>
                  </div>
                ))}
              </div>
            </section>
          </main>
        )}

        {activePage === "chat" && (
          <main className="chat-panel">
            <div className="chat-header">
              <div>
                <strong>{activeSession?.title || "New conversation"}</strong>
                <span className="chat-meta">
                  {activeSessionId ? `Session ${activeSessionId.slice(0, 8)}` : "Auto-creates on send"}
                </span>
              </div>
              <span className="pill">{messages.length} messages</span>
            </div>

            <div className="messages-scroll">
              {historyLoading ? (
                <div className="empty-state">
                  <p>Loading conversation messages…</p>
                </div>
              ) : messages.length === 0 && !isStreaming ? (
                <div className="empty-state">
                  <h3>How can we help today?</h3>
                  <p>
                    Ask about an order, product availability, returns and refunds, loyalty points,
                    or store policies. Policy & returns questions include TF-IDF source references.
                  </p>
                </div>
              ) : (
                messages.map((item, index) => (
                  <article key={`${item.created_at || index}-${index}`} className="turn">
                    <div className="bubble-user">
                      <p>{item.question}</p>
                      {item.created_at && (
                        <time dateTime={item.created_at}>{formatTime(item.created_at)}</time>
                      )}
                    </div>

                    <div className="bubble-assistant">
                      <div className="assistant-meta">
                        <span className={`intent-badge intent-${item.intent || "policy"}`}>
                          {INTENT_LABELS[item.intent] || item.intent || "Support"}
                        </span>
                        {item.agent && <span className="mode-badge">{item.agent} agent</span>}
                        {item.llm_mode && <span className="mode-badge">{item.llm_mode}</span>}
                      </div>
                      <p>{item.answer}</p>
                      <SourceList sources={item.sources} />
                    </div>
                  </article>
                ))
              )}

              {isStreaming && (
                <article className="turn">
                  <div className="bubble-user">
                    <p>{pipeline.activeQuestion}</p>
                  </div>
                  <div className="bubble-assistant streaming-card">
                    <div className="assistant-meta">
                      <span className="intent-badge">
                        {pipeline.intent
                          ? INTENT_LABELS[pipeline.intent] || pipeline.intent
                          : "Routing"}
                      </span>
                      <span className="mode-badge">Streaming · {progressPercent}%</span>
                    </div>
                    <p className="muted">
                      {routedSpecialist
                        ? `Running ${routedSpecialist.label.toLowerCase()} and preparing response…`
                        : "Classifying your question…"}
                    </p>
                  </div>
                </article>
              )}

              <div ref={messagesEndRef} />
            </div>

            <form className="composer" onSubmit={handleFormSubmit}>
              {chatError && (
                <div className="alert-error" role="alert">
                  {chatError}
                </div>
              )}

              <div className="composer-row">
                <textarea
                  rows={2}
                  maxLength={2000}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={handleComposerKeyDown}
                  placeholder="Ask about an order, product, return, loyalty, or store policy…"
                  disabled={isStreaming}
                />
                <button
                  type="submit"
                  className="btn-primary send-btn"
                  disabled={isStreaming || !draft.trim()}
                >
                  {isStreaming ? "Working…" : "Send"}
                </button>
              </div>

              <div className="composer-foot">
                <span>Press Enter to send · Shift+Enter for newline</span>
                <span>{draft.length}/2000</span>
              </div>
            </form>
          </main>
        )}

        {activePage === "agents" && (
          <main className="content-panel">
            <section className="panel">
              <div className="panel-head">
                <h2>Agent workspace</h2>
                <span className="pill">Direct specialist invocation</span>
              </div>
              <p className="muted small-copy">
                Call any specialist endpoint directly to inspect its answer, grounded SQLite/RAG
                context, and TF-IDF source relevance scores.
              </p>

              <div className="agent-selector" role="tablist" aria-label="Select specialist agent">
                {(agentsList.length > 0
                  ? agentsList
                  : SPECIALIST_AGENTS.map((a) => ({ id: a.id, name: a.label }))
                ).map((agent) => (
                  <button
                    key={agent.id}
                    type="button"
                    role="tab"
                    aria-selected={selectedAgent === agent.id}
                    className={`specialist-pill ${selectedAgent === agent.id ? "active" : ""}`}
                    onClick={() => {
                      setSelectedAgent(agent.id);
                      setAgentQuestion(AGENT_EXAMPLES[agent.id] || "");
                      setAgentResult(null);
                      setAgentError("");
                    }}
                  >
                    {agent.name}
                  </button>
                ))}
              </div>

              <form className="agent-form" onSubmit={handleRunAgent}>
                <label className="field">
                  <span>Question for {selectedAgent} specialist</span>
                  <textarea
                    rows={3}
                    maxLength={2000}
                    value={agentQuestion}
                    onChange={(e) => setAgentQuestion(e.target.value)}
                    placeholder="Enter a question to test this specialist directly…"
                    disabled={agentRunning}
                  />
                </label>

                {agentError && (
                  <div className="alert-error" role="alert">
                    {agentError}
                  </div>
                )}

                <div className="agent-form-foot">
                  <code>POST /api/agents/{selectedAgent}</code>
                  <button
                    type="submit"
                    className="btn-primary"
                    disabled={agentRunning || !agentQuestion.trim()}
                  >
                    {agentRunning ? "Running…" : "Run specialist"}
                  </button>
                </div>
              </form>
            </section>

            {agentResult && (
              <section className="panel result-panel">
                <div className="assistant-meta">
                  <span className={`intent-badge intent-${agentResult.agent || "policy"}`}>
                    {agentResult.agent}
                  </span>
                  <span className="mode-badge">{agentResult.llm_mode}</span>
                </div>

                <div className="result-block">
                  <h3>Answer</h3>
                  <p>{agentResult.answer}</p>
                </div>

                <div className="result-block">
                  <h3>Retrieved context</h3>
                  <pre className="context-box">{agentResult.context}</pre>
                </div>

                <div className="result-block">
                  <h3>Sources ({agentResult.sources?.length ?? 0})</h3>
                  {agentResult.sources?.length ? (
                    <SourceList sources={agentResult.sources} />
                  ) : (
                    <p className="muted small-copy">No source records attached for this query.</p>
                  )}
                </div>
              </section>
            )}
          </main>
        )}
      </div>
    </div>
  );
}

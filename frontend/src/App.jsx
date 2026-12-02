import { useEffect, useMemo, useRef, useState } from "react";

const TOKEN_STORAGE_KEY = "northstar_support_token";

const SPECIALIST_AGENTS = [
  { key: "order_agent", intent: "order", label: "Order specialist" },
  { key: "product_agent", intent: "product", label: "Product specialist" },
  { key: "returns_agent", intent: "returns", label: "Returns specialist" },
  { key: "loyalty_agent", intent: "loyalty", label: "Loyalty specialist" },
  { key: "policy_agent", intent: "policy", label: "Store policy specialist" },
];

const QUICK_PROMPTS = [
  { label: "Latest order status", text: "Can you check my latest order?" },
  { label: "Order #1 lookup", text: "Where is order #1?" },
  { label: "Wireless headphones", text: "Do you have wireless headphones in stock?" },
  { label: "Return policy", text: "How do I return a damaged item?" },
  { label: "Loyalty rewards", text: "How many loyalty points do I have?" },
  { label: "Shipping & payments", text: "What is your shipping and payment policy?" },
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

export default function App() {
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_STORAGE_KEY) || "");
  const [user, setUser] = useState(null);
  const [checkingSession, setCheckingSession] = useState(Boolean(localStorage.getItem(TOKEN_STORAGE_KEY)));

  const [health, setHealth] = useState(null);
  const [healthError, setHealthError] = useState("");

  const [email, setEmail] = useState("demo@retail.test");
  const [password, setPassword] = useState("Demo123!");
  const [authError, setAuthError] = useState("");
  const [loggingIn, setLoggingIn] = useState(false);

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

  const messagesEndRef = useRef(null);

  const progressPercent = useMemo(
    () => getPipelinePercent(pipeline.completedAgents, isStreaming),
    [pipeline.completedAgents, isStreaming]
  );

  const routedSpecialist = useMemo(() => {
    if (!pipeline.intent) return null;
    return SPECIALIST_AGENTS.find((item) => item.intent === pipeline.intent) || SPECIALIST_AGENTS[4];
  }, [pipeline.intent]);

  useEffect(() => {
    let active = true;
    async function loadHealth() {
      try {
        const response = await fetch("/api/health");
        if (!response.ok) {
          throw new Error(`Status ${response.status}`);
        }
        const data = await response.json();
        if (active) {
          setHealth(data);
          setHealthError("");
        }
      } catch {
        if (active) {
          setHealthError("Backend unreachable");
        }
      }
    }
    loadHealth();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!token) {
      setUser(null);
      setMessages([]);
      setCheckingSession(false);
      return;
    }

    let active = true;
    async function restoreSession() {
      if (!user) {
        setCheckingSession(true);
      }
      try {
        const meResponse = await fetch("/api/auth/me", {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!meResponse.ok) {
          throw new Error("Session invalid");
        }
        const meData = await meResponse.json();
        if (!active) return;
        setUser(meData);
        await loadHistory(token);
      } catch {
        if (!active) return;
        localStorage.removeItem(TOKEN_STORAGE_KEY);
        setToken("");
        setUser(null);
        setAuthError("Your session expired. Please sign in again.");
      } finally {
        if (active) {
          setCheckingSession(false);
        }
      }
    }

    async function loadHistory(activeToken) {
      setHistoryLoading(true);
      try {
        const historyResponse = await fetch("/api/chat/history", {
          headers: { Authorization: `Bearer ${activeToken}` },
        });
        if (!historyResponse.ok) {
          if (historyResponse.status === 401) {
            throw new Error("Session expired");
          }
          return;
        }
        const data = await historyResponse.json();
        if (active) {
          setMessages(Array.isArray(data.messages) ? data.messages : []);
        }
      } finally {
        if (active) {
          setHistoryLoading(false);
        }
      }
    }

    restoreSession();
    return () => {
      active = false;
    };
  }, [token]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, isStreaming]);

  function clearSession(reason = "") {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    setToken("");
    setUser(null);
    setMessages([]);
    setPipeline({ intent: "", completedAgents: [], activeQuestion: "", lastMode: "" });
    setChatError("");
    if (reason) {
      setAuthError(reason);
    }
  }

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
      setToken(data.access_token);
    } catch {
      setAuthError("Could not reach the support server. Ensure FastAPI is running.");
    } finally {
      setLoggingIn(false);
    }
  }

  async function submitQuestion(rawText) {
    const question = rawText.trim();
    if (!question || isStreaming) return;
    if (question.length > 2000) {
      setChatError("Messages must be 2,000 characters or fewer.");
      return;
    }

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

    try {
      const response = await fetch("/api/chat/stream", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ message: question }),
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
      }
    } catch (error) {
      setChatError(error instanceof Error ? error.message : "Failed to stream support response.");
    } finally {
      setIsStreaming(false);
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

  if (checkingSession) {
    return (
      <main className="auth-shell">
        <section className="auth-card">
          <div className="brand-mark">N</div>
          <h1>Northstar Customer Care</h1>
          <p className="muted">Restoring your support session…</p>
        </section>
      </main>
    );
  }

  if (!user) {
    return (
      <main className="auth-shell">
        <section className="auth-card">
          <div className="auth-header">
            <div className="brand-mark" aria-hidden="true">N</div>
            <div>
              <h1>Northstar Customer Care</h1>
              <p className="muted">Sign in to view orders, catalog stock, and store policies.</p>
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
            <span className="topbar-subtitle">Customer care</span>
          </div>
        </div>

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
              <li className={pipeline.completedAgents.includes("intent_agent") ? "step done" : isStreaming ? "step active" : "step"}>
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
                      ? "Queries SQLite store context"
                      : "Order, product, returns, loyalty, or policy"}
                  </small>
                </div>
              </li>

              <li
                className={
                  pipeline.completedAgents.includes("response_agent")
                    ? "step done"
                    : routedSpecialist && pipeline.completedAgents.includes(routedSpecialist.key) && isStreaming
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

            <div className="specialist-grid" aria-label="Available specialist nodes">
              {SPECIALIST_AGENTS.map((agent) => {
                const isSelected = pipeline.intent === agent.intent;
                const isDone = pipeline.completedAgents.includes(agent.key);
                return (
                  <span
                    key={agent.key}
                    className={`specialist-tag ${isDone ? "done" : isSelected ? "selected" : ""}`}
                  >
                    {INTENT_LABELS[agent.intent]}
                  </span>
                );
              })}
            </div>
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

          {health?.data && (
            <section className="panel stats-panel">
              <h2>Store dataset</h2>
              <dl className="stats-grid">
                <div>
                  <dt>Customers</dt>
                  <dd>{health.data.customers.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Products</dt>
                  <dd>{health.data.products.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Orders</dt>
                  <dd>{health.data.orders.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Order items</dt>
                  <dd>{health.data.order_items.toLocaleString()}</dd>
                </div>
              </dl>
            </section>
          )}
        </aside>

        <main className="chat-panel">
          <div className="messages-scroll">
            {historyLoading ? (
              <div className="empty-state">
                <p>Loading your conversation history…</p>
              </div>
            ) : messages.length === 0 && !isStreaming ? (
              <div className="empty-state">
                <h3>How can we help today?</h3>
                <p>
                  Ask about an order, product availability, returns and refunds, loyalty points, or
                  store policies. Watch the LangGraph pipeline route each question in real time.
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
                      {item.llm_mode && <span className="mode-badge">{item.llm_mode}</span>}
                    </div>
                    <p>{item.answer}</p>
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
                      {pipeline.intent ? INTENT_LABELS[pipeline.intent] || pipeline.intent : "Routing"}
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
      </div>
    </div>
  );
}

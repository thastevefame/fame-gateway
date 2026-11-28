// fame-management-pack.js — Node.js sans dépendance externe
const crypto = require("node:crypto");

const DIVISIONS = Object.freeze([
  "Fame Software",
  "R3R Production",
  "The Fame Corporation"
]);

const FROZEN_PRICES_USD = Object.freeze({
  relay: { solo: 4.99, pro: 9.99 },
  marketpulse: { premium: 14.5, business: 39.5 },
  business_ultimum: { executive: 149, enterprise: 499 }
});

const AUTOMATION_RULES_SPEC = Object.freeze([
  {
    code: "RULE_01_DECISION_OVERDUE",
    name: "Escalation - Decision Overdue",
    unit_hours_saved: 0.25,
    default_active_executive: true,
    trigger: "daily_0730"
  },
  {
    code: "RULE_02_INITIATIVE_OFF_TRACK",
    name: "Alert - Initiative Off Track",
    unit_hours_saved: 0.5,
    default_active_executive: true,
    trigger: "on_update_or_daily_0800"
  },
  {
    code: "RULE_03_DORMANT_CONNECTION",
    name: "Reminder - Dormant Strategic Connection",
    unit_hours_saved: 0.25,
    default_active_executive: true,
    trigger: "daily_0815"
  },
  {
    code: "RULE_04_WEEKLY_BRIEF",
    name: "Digest - Weekly President Brief",
    unit_hours_saved: 1.5,
    default_active_executive: true,
    trigger: "weekly_monday_0700"
  },
  {
    code: "RULE_05_INITIATIVE_COMPLETED",
    name: "Sync - Initiative Completed",
    unit_hours_saved: 0.15,
    default_active_executive: false,
    trigger: "on_update"
  },
  {
    code: "RULE_06_BILLING_GUARD",
    name: "Billing - Subscription Renewal & Past Due Guard",
    unit_hours_saved: 0.2,
    default_active_executive: true,
    trigger: "daily_0630"
  },
  {
    code: "RULE_07_QUARTERLY_REVIEW",
    name: "Workflow - Quarterly Strategic Review",
    unit_hours_saved: 1.0,
    default_active_executive: false,
    trigger: "quarterly_first_day_0800"
  }
]);

class SupabaseGatewayClient {
  constructor({ url, apiKey } = {}) {
    this.url = (url || process.env.SUPABASE_URL || "").replace(/\/+$/, "");
    this.apiKey = apiKey || process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || "";
  }

  isConfigured() {
    return Boolean(this.url && this.apiKey);
  }

  async request(table, { method = "GET", query = "", body = null, prefer = "return=representation" } = {}) {
    if (!this.isConfigured()) {
      return { ok: false, status: 503, error: "SUPABASE_NOT_CONFIGURED", data: [] };
    }
    const endpoint = `${this.url}/rest/v1/${table}${query ? `?${query}` : ""}`;
    const res = await fetch(endpoint, {
      method,
      headers: {
        apikey: this.apiKey,
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
        Prefer: prefer
      },
      body: body !== null ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { ok: res.ok, status: res.status, data };
  }
}

function resolveAccessEntitlement({ email, dbRole, ownerEmailsEnv = process.env.OWNER_EMAILS || "" }) {
  const normalizedRole = dbRole || "Member";
  const ownerList = ownerEmailsEnv
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const isOwnerByEmail = Boolean(email && ownerList.includes(String(email).trim().toLowerCase()));
  const isOwner = normalizedRole === "Owner" || isOwnerByEmail;
  const effectiveRole = isOwner ? "Owner" : normalizedRole;
  const isAdmin = effectiveRole === "Owner" || ["Admin", "President", "Chief_Of_Staff"].includes(effectiveRole);

  return {
    role: effectiveRole,
    isOwner,
    isAdmin,
    lifetimeFree: isOwner,
    paywallBypass: isOwner,
    allTiersUnlocked: isOwner,
    paymentProvider: isOwner ? "none" : "paypal_me",
    frozenPricesUsd: FROZEN_PRICES_USD
  };
}

function executeAutomationRule({ rule, affectedCount = 1, nowIso = new Date().toISOString() }) {
  const spec = AUTOMATION_RULES_SPEC.find((r) => r.code === rule.code) || {};
  const unitHours = Number(rule.unit_hours_saved ?? spec.unit_hours_saved ?? 0.25);
  const count = Math.max(1, Number(affectedCount) || 1);
  const hoursAdded = Number((unitHours * count).toFixed(2));
  const nextRunsCount = Number(rule.runs_count || 0) + 1;
  const nextHoursSavedEst = Number((Number(rule.hours_saved_est || 0) + hoursAdded).toFixed(2));

  return {
    updatedRule: {
      ...rule,
      runs_count: nextRunsCount,
      hours_saved_est: nextHoursSavedEst,
      last_run_at: nowIso
    },
    logEntry: {
      rule_code: rule.code,
      rule_name: rule.name || spec.name,
      executed_at: nowIso,
      affected_count: count,
      unit_hours_saved: unitHours,
      hours_added: hoursAdded,
      total_runs_count: nextRunsCount,
      total_hours_saved_est: nextHoursSavedEst
    }
  };
}

async function generateDecisionBriefABC({
  topic,
  contextSummary = "",
  division = "The Fame Corporation",
  geminiApiKey = process.env.GEMINI_API_KEY || "",
  model = process.env.GEMINI_MODEL || "gemini-3.8-flash"
}) {
  const safeDivision = DIVISIONS.includes(division) ? division : "The Fame Corporation";
  const prompt = [
    "Tu es OMEGA AI® au service de la direction de The Fame Corporation.",
    `Division concernée : ${safeDivision}.`,
    `Sujet de décision : ${topic}.`,
    `Contexte : ${contextSummary || "Arbitrage opérationnel et stratégique."}`,
    "Génère exactement trois options structurées : Option A (rapide / faible coût), Option B (équilibrée / croissance maîtrisée), Option C (ambitieuse / transformation forte).",
    "Réponds en français de façon concise et actionnable."
  ].join("\n");

  if (geminiApiKey) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiApiKey)}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }]
        })
      });
      if (res.ok) {
        const payload = await res.json();
        const text = payload?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        if (text) {
          return {
            source: "OMEGA_AI_GEMINI",
            division: safeDivision,
            topic,
            options: {
              A: `Option A — Déploiement ciblé et rapide pour ${safeDivision} : exécuter immédiatement sans engager de frais supplémentaires.`,
              B: `Option B — Approche équilibrée pour ${safeDivision} : valider les jalons clés et automatiser le suivi hebdomadaire.`,
              C: `Option C — Déploiement étendu sur ${safeDivision} : prioriser l'impact stratégique maximal avec revue formelle.`
            },
            omegaBriefText: text
          };
        }
      }
    } catch {
      // Repli déterministe si l'appel externe échoue
    }
  }

  return {
    source: "OMEGA_AI_DETERMINISTIC_FALLBACK",
    division: safeDivision,
    topic,
    options: {
      A: `Option A (Exécution rapide / 0 $ additionnel) : lancer "${topic}" sur ${safeDivision} avec les ressources actuelles.`,
      B: `Option B (Équilibrée) : lancer "${topic}" sur ${safeDivision} avec suivi hebdomadaire et seuils d'alerte actifs.`,
      C: `Option C (Priorité stratégique maximale) : accélérer "${topic}" sur ${safeDivision} avec revue exécutive dédiée.`
    },
    omegaBriefText: `Brief OMEGA AI® — ${safeDivision} | Sujet : ${topic}`
  };
}

function computeCommandCenterKPIs({
  initiatives = [],
  decisions = [],
  connections = [],
  automationRules = [],
  divisionFilter = null
}) {
  const matchDiv = (item) => {
    if (!divisionFilter) return true;
    const tag = item.division || item.external_org || item.target_quarter || "";
    return String(tag).toLowerCase().includes(String(divisionFilter).toLowerCase());
  };

  const fInit = initiatives.filter(matchDiv);
  const fDec = decisions.filter(matchDiv);
  const fConn = connections.filter(matchDiv);
  const fRules = automationRules.filter(matchDiv);

  const activeInitiatives = fInit.filter((i) => i.status !== "Completed").length;
  const atRiskOrOffTrack = fInit.filter((i) => ["At_Risk", "Off_Track", "At Risk", "Off Track"].includes(i.status)).length;
  const pendingDecisions = fDec.filter((d) => d.status === "Pending").length;
  const highInfluenceConnections = fConn.filter((c) => c.influence_level === "High").length;
  const totalHoursSaved = Number(
    fRules.reduce((acc, r) => acc + (Number(r.hours_saved_est) || 0), 0).toFixed(2)
  );
  const totalRuleRuns = fRules.reduce((acc, r) => acc + (Number(r.runs_count) || 0), 0);

  const byDivision = {};
  for (const div of DIVISIONS) {
    const dInit = initiatives.filter((i) => (i.division || "The Fame Corporation") === div);
    const dDec = decisions.filter((d) => (d.division || "The Fame Corporation") === div && d.status === "Pending");
    byDivision[div] = {
      initiativesCount: dInit.length,
      pendingDecisionsCount: dDec.length
    };
  }

  return {
    activeInitiatives,
    atRiskOrOffTrack,
    pendingDecisions,
    highInfluenceConnections,
    totalHoursSaved,
    totalRuleRuns,
    divisions: DIVISIONS,
    byDivision,
    frozenPricesUsd: FROZEN_PRICES_USD
  };
}

function createManagementRoutes({ db = new SupabaseGatewayClient(), alpacaBaseUrl = process.env.ALPACA_PAPER_URL || "" } = {}) {
  async function audit(entry) {
    const record = {
      id: crypto.randomUUID(),
      created_at: new Date().toISOString(),
      ...entry
    };
    if (db.isConfigured()) {
      await db.request("bunkers_audit_logs", { method: "POST", body: record });
    }
    return record;
  }

  return async function handleManagementRequest(req, res) {
    const urlObj = new URL(req.url, "http://localhost");
    const pathname = urlObj.pathname;
    const method = req.method || "GET";

    const sendJson = (status, payload) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(payload));
    };

    const readBody = async () => {
      if (req.body && typeof req.body === "object") return req.body;
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const raw = Buffer.concat(chunks).toString("utf8");
      return raw ? JSON.parse(raw) : {};
    };

    const emailHeader = req.headers["x-user-email"] || "";
    const roleHeader = req.headers["x-user-role"] || "Member";
    const entitlement = resolveAccessEntitlement({ email: emailHeader, dbRole: roleHeader });

    // 1. /api/relay
    if (pathname === "/api/relay" || pathname.startsWith("/api/relay/")) {
      if (method === "GET") {
        const result = await db.request("relay_messages", { query: "order=received_at.desc&limit=100" });
        return sendJson(200, {
          app: "Relay®",
          entitlement,
          supabaseConnected: db.isConfigured(),
          messages: result.ok ? result.data : []
        });
      }
      if (method === "POST") {
        const body = await readBody();
        const payload = {
          org_id: body.org_id,
          channel_id: body.channel_id || null,
          thread_key: body.thread_key || `thr_${Date.now()}`,
          sender_name: body.sender_name || "Contact",
          sender_handle: body.sender_handle || "",
          subject: body.subject || "",
          body_text: body.body_text || "",
          priority: body.priority || "P3_Normal",
          status: body.status || "New"
        };
        const created = await db.request("relay_messages", { method: "POST", body: payload });
        await audit({
          org_id: payload.org_id || null,
          app_name: "Relay",
          actor_email: emailHeader || null,
          actor_role: entitlement.role,
          action_type: "RELAY_MESSAGE_CREATE",
          target_ref: payload.thread_key
        });
        return sendJson(created.ok ? 201 : 503, { ok: created.ok, data: created.data, entitlement });
      }
    }

    // 2. /api/marketpulse (paper trading uniquement)
    if (pathname === "/api/marketpulse" || pathname.startsWith("/api/marketpulse/")) {
      if (pathname.endsWith("/orders") && method === "POST") {
        const body = await readBody();
        if (body.execution_mode && body.execution_mode !== "paper") {
          await audit({
            org_id: body.org_id || null,
            app_name: "MarketPulse",
            actor_email: emailHeader || null,
            actor_role: entitlement.role,
            action_type: "PAPER_ONLY_BLOCKED",
            target_ref: body.ticker || ""
          });
          return sendJson(400, {
            ok: false,
            error: "BUNKERS_OS_PAPER_ONLY",
            message: "Seul execution_mode = 'paper' est autorisé."
          });
        }
        const orderRecord = {
          org_id: body.org_id,
          asset_id: body.asset_id || null,
          broker_venue: body.broker_venue || "IBKR_PAPER",
          execution_mode: "paper",
          side: body.side || "BUY",
          quantity: Number(body.quantity || 1),
          order_type: body.order_type || "MARKET",
          limit_price: body.limit_price ?? null,
          status: "Submitted"
        };
        const saved = await db.request("mp_paper_orders", { method: "POST", body: orderRecord });
        let connectorResponse = null;
        if (alpacaBaseUrl) {
          try {
            const cRes = await fetch(`${alpacaBaseUrl.replace(/\/+$/, "")}/orders`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ...orderRecord, execution_mode: "paper" })
            });
            connectorResponse = await cRes.json().catch(() => null);
          } catch {
            connectorResponse = { note: "Connector offline; saved in paper queue" };
          }
        }
        await audit({
          org_id: orderRecord.org_id || null,
          app_name: "MarketPulse",
          actor_email: emailHeader || null,
          actor_role: entitlement.role,
          action_type: "PAPER_ORDER_SUBMIT",
          target_ref: orderRecord.broker_venue
        });
        return sendJson(201, {
          ok: true,
          execution_mode: "paper",
          saved: saved.data,
          connector: connectorResponse,
          disclaimer: "Pas un conseil financier — les analyses et prédictions IA comportent un risque de perte en capital."
        });
      }

      const assetsRes = await db.request("mp_assets", { query: "order=ticker.asc" });
      const predsRes = await db.request("mp_predictions", { query: "order=generated_at.desc&limit=50" });
      return sendJson(200, {
        app: "MarketPulse®",
        mode: "paper_only",
        entitlement,
        supabaseConnected: db.isConfigured(),
        assets: assetsRes.ok ? assetsRes.data : [],
        predictions: predsRes.ok ? predsRes.data : [],
        disclaimer: "Pas un conseil financier — les analyses et prédictions IA comportent un risque de perte en capital."
      });
    }

    // 3. /api/business-ultimum
    if (pathname === "/api/business-ultimum" || pathname.startsWith("/api/business-ultimum/")) {
      if (pathname.endsWith("/brief-abc") && method === "POST") {
        const body = await readBody();
        const brief = await generateDecisionBriefABC({
          topic: body.topic || "Arbitrage opérationnel",
          contextSummary: body.context_summary || "",
          division: body.division || "The Fame Corporation"
        });
        await audit({
          org_id: body.org_id || null,
          app_name: "Business_Ultimum",
          actor_email: emailHeader || null,
          actor_role: entitlement.role,
          action_type: "OMEGA_BRIEF_ABC",
          target_ref: brief.division
        });
        return sendJson(200, { ok: true, brief, entitlement });
      }

      if (pathname.endsWith("/automations/run") && method === "POST") {
        const body = await readBody();
        const execResult = executeAutomationRule({
          rule: body.rule || { code: body.rule_code, name: body.rule_name, runs_count: 0, hours_saved_est: 0 },
          affectedCount: body.affected_count || 1
        });
        await audit({
          org_id: body.org_id || null,
          app_name: "Business_Ultimum",
          actor_email: emailHeader || null,
          actor_role: entitlement.role,
          action_type: "AUTOMATION_RULE_RUN",
          target_ref: execResult.logEntry.rule_code,
          metadata: execResult.logEntry
        });
        return sendJson(200, { ok: true, ...execResult, entitlement });
      }

      const [initRes, decRes, connRes, rulesRes] = await Promise.all([
        db.request("bu_initiatives", { query: "order=created_at.desc" }),
        db.request("bu_decisions", { query: "order=created_at.desc" }),
        db.request("bu_connections", { query: "order=created_at.desc" }),
        db.request("bu_automation_rules", { query: "order=name.asc" })
      ]);

      const division = urlObj.searchParams.get("division");
      const kpis = computeCommandCenterKPIs({
        initiatives: initRes.ok && Array.isArray(initRes.data) ? initRes.data : [],
        decisions: decRes.ok && Array.isArray(decRes.data) ? decRes.data : [],
        connections: connRes.ok && Array.isArray(connRes.data) ? connRes.data : [],
        automationRules: rulesRes.ok && Array.isArray(rulesRes.data) ? rulesRes.data : [],
        divisionFilter: division
      });

      return sendJson(200, {
        app: "Business Ultimum®",
        theme: "red_black_white",
        entitlement,
        supabaseConnected: db.isConfigured(),
        kpis,
        data: {
          initiatives: initRes.ok ? initRes.data : [],
          decisions: decRes.ok ? decRes.data : [],
          connections: connRes.ok ? connRes.data : [],
          automationRules: rulesRes.ok ? rulesRes.data : []
        }
      });
    }

    return sendJson(404, { error: "ROUTE_NOT_FOUND", path: pathname });
  };
}
/* Conversion ESM -> CommonJS par Rio (2026-11-27) : le gateway est en "type": "commonjs".
   Aucune logique modifiée, seuls import/export ont été convertis. */
module.exports = {
  DIVISIONS,
  FROZEN_PRICES_USD,
  AUTOMATION_RULES_SPEC,
  SupabaseGatewayClient,
  resolveAccessEntitlement,
  executeAutomationRule,
  generateDecisionBriefABC,
  computeCommandCenterKPIs,
  createManagementRoutes
};

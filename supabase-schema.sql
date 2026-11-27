-- ============================================================================
-- fame-gateway — Schéma Supabase (Postgres) pour les 3 apps Fame Software
--   Relay® (inbox unifiée) · MarketPulse® (trading / OMEGA AI)
--   Business Ultimum® (système d'exploitation présidentiel)
--
-- DRAFT UNIQUEMENT — à appliquer dans le SQL Editor de Supabase.
-- Ne pas exécuter ailleurs. Ne jamais commiter de clé Supabase.
--
-- Règles de conception (plan Gemini, 27 nov. 2026) :
--   * Remplace localStorage : données partagées entre appareils, temps réel.
--   * RBAC : les rôles vivent dans access_grants (modifiables dans les réglages),
--     jamais codés en dur dans le frontend. Owner = accès gratuit à vie.
--   * Bunkers OS : RLS activé sur chaque table (politiques à affiner par app),
--     jetons chiffrés AES-256-GCM avant stockage, audit complet.
--   * Aucun email ni secret en dur dans le code ou le frontend.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- Organisations (The Fame Corporation + divisions : Fame Software, R3R Production)
-- ---------------------------------------------------------------------------
create table if not exists organizations (
  id            uuid primary key default gen_random_uuid(),
  name          text not null,                       -- ex. 'The Fame Corporation'
  parent_id     uuid references organizations(id) on delete set null,
  industry      text,                                -- ex. 'Entertainment / Music / Software'
  president_id  uuid,                                -- référence users.id (ajoutée après users)
  tier          text not null default 'Executive' check (tier in ('Executive', 'Enterprise')),
  status        text not null default 'Active' check (status in ('Active', 'Trial', 'Past Due', 'Canceled')),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
-- RLS : lecture limitée aux membres de l'organisation (politique à compléter
-- avec auth.uid() une fois Supabase Auth branché).

-- ---------------------------------------------------------------------------
-- Utilisateurs (comptes des 3 apps — un seul compte par email)
-- ---------------------------------------------------------------------------
create table if not exists users (
  id              uuid primary key default gen_random_uuid(),
  email           text not null unique,              -- minuscule, unique
  display_name    text,
  organization_id uuid references organizations(id) on delete set null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

-- Lien président -> utilisateur (défini après la création des deux tables).
alter table organizations
  add constraint organizations_president_fk
  foreign key (president_id) references users(id) on delete set null;

-- ---------------------------------------------------------------------------
-- Access Grants — rôles et droits (source de vérité pour POST /api/session/role)
--   Owner = accès gratuit à vie, tous paliers, sans paywall.
--   Admin / President / Member = quotas et paywall selon le palier.
--   Modifiable dans les réglages de chaque app ; jamais codé en dur.
-- ---------------------------------------------------------------------------
create table if not exists access_grants (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references users(id) on delete cascade,
  app             text not null check (app in ('relay', 'marketpulse', 'business_ultimum')),
  role            text not null default 'Member'
                  check (role in ('Owner', 'Admin', 'President', 'Member')),
  status          text not null default 'Active'
                  check (status in ('Active', 'Trial', 'Past Due', 'Canceled')),
  lifetime_free   boolean not null default false,    -- true pour Owner
  trial_ends_at   timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (user_id, app)
);
create index if not exists access_grants_user_idx on access_grants(user_id);
create index if not exists access_grants_app_role_idx on access_grants(app, role);

-- ---------------------------------------------------------------------------
-- Initiatives (Business Ultimum — Strategic Dominance & OKRs)
-- ---------------------------------------------------------------------------
create table if not exists initiatives (
  id              uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  owner_id        uuid references users(id) on delete set null,
  title           text not null,
  description     text,
  status          text not null default 'Active'
                  check (status in ('Draft', 'Active', 'Paused', 'Done', 'Canceled')),
  progress_pct    int not null default 0 check (progress_pct between 0 and 100),
  due_date        date,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists initiatives_org_idx on initiatives(organization_id);

-- ---------------------------------------------------------------------------
-- Décisions (Business Ultimum — Decisions & Briefs, options A / B / C explicites)
-- ---------------------------------------------------------------------------
create table if not exists decisions (
  id              uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  initiative_id   uuid references initiatives(id) on delete set null,
  title           text not null,
  -- Options A, B, C : description + impact, une seule sélectionnée.
  option_a        jsonb not null default '{}'::jsonb,  -- {description, impact}
  option_b        jsonb not null default '{}'::jsonb,
  option_c        jsonb not null default '{}'::jsonb,
  selected_option text check (selected_option in ('A', 'B', 'C')),
  recommendation  text,                              -- recommandation OMEGA AI
  confidence      int check (confidence between 0 and 100),
  status          text not null default 'Open'
                  check (status in ('Open', 'Decided', 'Rejected')),
  decided_at      timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists decisions_org_idx on decisions(organization_id);

-- ---------------------------------------------------------------------------
-- Messages (Relay — boîte de réception unifiée : Messenger, X, WhatsApp,
-- Telegram, SMS, Google Chat, Email, Instagram DM)
-- ---------------------------------------------------------------------------
create table if not exists messages (
  id              uuid primary key default gen_random_uuid(),
  organization_id uuid references organizations(id) on delete cascade,
  channel         text not null
                  check (channel in ('messenger', 'x', 'whatsapp', 'telegram',
                                     'sms', 'google_chat', 'email', 'instagram')),
  channel_message_id text,                           -- ID côté plateforme
  thread_id       text,
  sender          text not null,                     -- nom / handle de l'expéditeur
  sender_id       text,
  body            text not null,
  direction       text not null default 'inbound' check (direction in ('inbound', 'outbound')),
  status          text not null default 'unread'
                  check (status in ('unread', 'read', 'replied', 'archived')),
  received_at     timestamptz not null default now(),
  created_at      timestamptz not null default now()
);
create index if not exists messages_org_channel_idx on messages(organization_id, channel);
create index if not exists messages_thread_idx on messages(thread_id);

-- ---------------------------------------------------------------------------
-- Prédictions (MarketPulse — signaux OMEGA AI, avec confiance 0-100)
-- ---------------------------------------------------------------------------
create table if not exists predictions (
  id              uuid primary key default gen_random_uuid(),
  organization_id uuid references organizations(id) on delete cascade,
  symbol          text not null,                     -- ex. 'NVDA', 'BTC'
  direction       text not null check (direction in ('buy', 'sell', 'hold')),
  confidence      int not null check (confidence between 0 and 100),
  price_at_signal numeric,
  note            text,                              -- raison du signal (OMEGA AI)
  -- Avertissement réglementaire : toute prédiction affichée doit porter
  -- « Pas un conseil financier — les analyses et prédictions IA comportent
  -- un risque de perte en capital ».
  auto_executed   boolean not null default false,    -- true si l'ordre auto est parti
  order_ref       text,                              -- référence ordre Alpaca (papier)
  created_at      timestamptz not null default now()
);
create index if not exists predictions_org_symbol_idx on predictions(organization_id, symbol);

-- ---------------------------------------------------------------------------
-- Audit Logs (Bunkers OS — Security_Audit_Logs : toute action sensible)
-- ---------------------------------------------------------------------------
create table if not exists audit_logs (
  id              uuid primary key default gen_random_uuid(),
  organization_id uuid references organizations(id) on delete set null,
  user_id         uuid references users(id) on delete set null,
  action          text not null,                     -- ex. 'role.changed', 'order.placed'
  entity          text,                              -- ex. 'access_grants', 'orders'
  entity_id       text,
  details         jsonb not null default '{}'::jsonb, -- jamais de secret ici
  created_at      timestamptz not null default now()
);
create index if not exists audit_logs_org_idx on audit_logs(organization_id);
create index if not exists audit_logs_action_idx on audit_logs(action);

-- ---------------------------------------------------------------------------
-- App Errors (Auto-Debug — journal centralisé, miroir de GET /api/debug/errors)
-- ---------------------------------------------------------------------------
create table if not exists app_errors (
  id              uuid primary key default gen_random_uuid(),
  app             text not null check (app in ('relay', 'marketpulse', 'business_ultimum', 'fame-gateway')),
  method          text,
  path            text,
  status          int,
  message         text,                              -- jamais de secret
  diagnosis       text,                              -- diagnostic de l'Assistant IA
  fix_suggested   text,                              -- correction proposée
  resolved        boolean not null default false,
  created_at      timestamptz not null default now()
);
create index if not exists app_errors_app_idx on app_errors(app, created_at desc);

-- ---------------------------------------------------------------------------
-- App Versions (Auto-Updates — indicateur « Version à jour »)
-- ---------------------------------------------------------------------------
create table if not exists app_versions (
  id              uuid primary key default gen_random_uuid(),
  app             text not null unique check (app in ('relay', 'marketpulse', 'business_ultimum')),
  version         text not null,                     -- ex. '1.0.0'
  is_current      boolean not null default true,
  released_at     timestamptz not null default now(),
  notes           text
);

-- ---------------------------------------------------------------------------
-- RLS (Row Level Security) — à activer et affiner par app une fois
-- Supabase Auth branché. Exemple de base (lecture : membres de l'org) :
--
--   alter table organizations enable row level security;
--   create policy "org members read" on organizations
--     for select using (auth.uid() in (
--       select id from users where organization_id = organizations.id));
--
-- Répéter pour chaque table ci-dessus. Les jetons (Meta, Alpaca, X…)
-- sont stockés chiffrés AES-256-GCM côté serveur uniquement — jamais
-- dans ces tables en clair, jamais dans le frontend.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- Données de départ (graines — adapter les emails avant exécution)
-- ---------------------------------------------------------------------------
-- insert into organizations (name, industry, tier, status) values
--   ('The Fame Corporation', 'Entertainment / Music / Software', 'Executive', 'Active');
-- Les divisions (Fame Software, R3R Production) se rattachent via parent_id.
-- Les rôles Owner se créent via access_grants (role='Owner', lifetime_free=true).

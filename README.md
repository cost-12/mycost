# Documentação Técnica de Manutenção

Documentação voltada exclusivamente à manutenção, operação de build/deploy, arquitetura front-end e backend edge (Cloudflare Workers + D1 + Apify), persistência de estado, segurança e governança técnica do repositório `mycost`.

---

## 1. Visão Geral da Arquitetura

O projeto combina:

1. **Front-end estático monolítico (`index.html`)** — HTML5, CSS3 e JavaScript puro (ES2022+, `"use strict"`), empacotado pelo **Vite 8** (`appType: 'mpa'`, `base: './'`) para `dist/`.
2. **Backend Edge em Cloudflare Workers (`worker/`)** — serve os assets estáticos de `dist/` via binding `ASSETS` (com headers de segurança HTTP) e expõe a API `/api/*` para:
   - vitrine de **Achados, Comparação Multi-Plataforma & Histórico por Períodos** persistida em **Cloudflare D1** (`mycost-deals-db`);
   - extração e busca sob demanda em marketplaces (**OLX, Mercado Livre, Amazon BR e Shopee BR**) via **Apify Store Actors**;
   - proxy com cache na edge para a **GitHub REST API** (`/api/github`).

### Estrutura do Repositório

| Caminho | Função técnica |
| --- | --- |
| `index.html` | Monólito do front-end (~8.570 linhas): SEO/meta, pre-paint script, CSS completo (2 temas), shell HTML, dicionário `I18N`, `DATA` e engine `APP` (incl. comparação lado a lado, exportação JSON e painel de alertas). |
| `worker/index.ts` | Roteador HTTP + handler `scheduled()` (Cron Trigger) do Cloudflare Worker (`/api/health`, `/api/deals`, `/api/github`, `/api/admin/*` e fallback para `env.ASSETS`). |
| `worker/alerts.ts` | Motor de avaliação de queda/preço-alvo, deduplicação por cooldown (`ALERT_COOLDOWN_HOURS`), persistência em `price_alerts` e envio de Webhook (Discord Embed, Telegram Bot API ou JSON/Slack). |
| `worker/deals-store.ts` | Camada de acesso e transações em lote (`env.DB.batch`) no Cloudflare D1 + listagem `auto_track` + rotina `canonicalizeExistingDatabaseRecords`. |
| `worker/link-parser.ts` | Detecção de plataforma, canonicalização de URLs (remoção de tracking/UTM/ASIN), formatação inteligente de títulos (`formatSmartTitle`) e parser público OG/JSON-LD com proteção SSRF. |
| `worker/apify-client.ts` | Cliente da API Apify (`run-sync-get-dataset-items`) para busca e extração em OLX, Mercado Livre, Amazon BR e Shopee BR. |
| `worker/security.ts` | Allowlist de CORS, headers de segurança HTTP (`applySecurityHeaders`, `jsonResponse`), logs JSON estruturados e autenticação `ADMIN_SECRET` em tempo constante (SHA-256 + `timingSafeEqual`). |
| `worker/types.ts` / `worker/env.d.ts` | Tipos de domínio (`CuratedDealDTO`, ofertas, snapshots, `PriceAlertRow`) e tipagem dos bindings/handlers do Worker (`DB`, `ASSETS`, `scheduled`, secrets). |
| `migrations/` | Migrações incrementais do Cloudflare D1: `0001` → `0005` (`0003` expande categorias/cupom/pagamento, `0004` adiciona `price_increase` e cooldown por oferta, `0005` adiciona campos estruturados de PIX, parcelado, modalidade/valor de frete e retirada em loja/agência). |
| `wrangler.jsonc` | Configuração do Worker `mycost`, observabilidade (logs/traces + `CF_VERSION_METADATA`), Cron Trigger 3x/dia (`0 11,17,23 * * *`), binding `ASSETS` (`./dist`), D1 `mycost-deals-db` e variáveis públicas (incl. Sentry). |
| `vite.config.ts` | Configuração do Vite 8 + plugin `aisSyncStaticAndImportmapPlugin` (importmaps e cópia de assets estáticos não importados via ES module). |
| `src/sentry.ts` | Inicialização do `@sentry/browser` (`mycost-frontend`) com Tracing distribuído, Session Replay e release automático em build. |
| `src/bookmarklet-extractor.ts` | Extrator puro (preço PIX, parcelado, modalidade/valor de frete, retirada), codec Base64URL (`?import_deal=`) e gerador do Bookmarklet multi-loja (`buildBookmarkletHref`) para captura em 1 clique no navegador logado. |
| `src/assets/images/` | Backdrops otimizados em WebP (1376×768) do tema `liquid` (`liquid_blur_ambient_*.webp` ~23 KB e `liquid_blur_hero_*.webp` ~35 KB). |
| `public/` | `favicon.ico` único e `_headers` (cabeçalhos de segurança HTTP e cache imutável `/assets/*` aplicados diretamente pela borda do Workers Static Assets). |
| `package.json` / `tsconfig*.json` | Scripts de build, checagem de tipos (`tsconfig.json` + `tsconfig.worker.json`) e comandos Wrangler. |
| `.env.example` / `.gitignore` | Template de variáveis/secrets locais e exclusões de build/segredos (`dist/`, `.wrangler/`, `.dev.vars`). |
| `.github/` | Formulários de Issues (`.github/ISSUE_TEMPLATE/`) e pipeline CI (`.github/workflows/ci.yml`) rodando `lint`, `test`, `build` e validação das migrações D1. |
| `tests/worker.test.mjs` | Suíte de testes unitários Node 22 (`npm test`) para motor de alertas bidirecionais, categorias, parser de links e sintaxe dos scripts inline de `index.html`. |

---

## 2. Ambiente, Scripts, Variáveis e Deploy

### Pré-requisitos
- Node.js 22+ (compatível com Vite 8 e `@types/node` 22) ou Bun.
- Wrangler (`npx wrangler`) para desenvolvimento/deploy do projeto com `wrangler.jsonc` (ou Cloudflare CLI `cf` para inspeção de recursos da conta).

### Scripts (`package.json`)

```bash
npm run dev                # Sobe Vite dev server em 0.0.0.0:3000 (modo estático/fallback)
npm run build              # Gera bundle estático em dist/
npm run preview            # Serve dist/ localmente
npm run lint               # Executa tsc --noEmit && tsc -p tsconfig.worker.json --noEmit
npm test                   # Executa testes unitários Node 22 (alertas, parser e scripts inline)
npm run worker:dev         # Executa Worker + D1 local + dist/ via Wrangler
npm run worker:deploy      # Publica Worker e assets (executar npm run build antes)
npm run worker:types       # Gera tipos de bindings a partir de wrangler.jsonc
npm run db:migrate:local   # Aplica migrations/ no D1 local
npm run db:migrate:remote  # Aplica migrations/ no D1 remoto (produção)
```

> **Hooks automáticos**: `predev`, `prebuild` e `prelint` garantem a instalação de `node_modules/.bin` quando ausente.

### Variáveis e Secrets do Cloudflare Worker

| Nome | Tipo | Origem | Função |
| --- | --- | --- | --- |
| `ADMIN_SECRET` | Secret (Runtime) | Cloudflare Workers Runtime Secrets / `.dev.vars` | Chave Bearer exigida em todas as rotas `/api/admin/*`. |
| `APIFY_API_TOKEN` | Secret (Runtime) | Cloudflare Workers Runtime Secrets / `.dev.vars` | Token da Apify usado em `/api/admin/parse-link`, `/api/admin/apify/search`, `/api/admin/products/:id/refresh-apify` e Cron `auto_track`. |
| `ALERT_WEBHOOK_URL` | Secret (Runtime, opcional) | Cloudflare Workers Runtime Secrets / `.dev.vars` | Webhook Discord, Telegram Bot API (`sendMessage?chat_id=...`) ou JSON/Slack para alertas bidirecionais (preço-alvo, queda, alta `price_increase` e oferta oficial ≥ 15% OFF). |
| `ALERT_COOLDOWN_HOURS` | Var (`wrangler.jsonc`) | `"24"` | Janela mínima de deduplicação por oferta/loja (horas), furada automaticamente se houver variação ≥ 5% (para cima ou para baixo). |
| `ALLOWED_ORIGIN` | Var (`wrangler.jsonc`) | `https://mycost.apps-6a2.workers.dev,http://localhost:3000,http://127.0.0.1:8787` | Lista CSV de origens permitidas em CORS (sempre reflete apenas uma origem válida por resposta). |
| `PUBLIC_DEALS_CACHE_TTL` | Var (`wrangler.jsonc`) | `"300"` | TTL em segundos do cache de borda em `GET /api/deals`. |
| `SENTRY_DSN` / `SENTRY_ENVIRONMENT` / `SENTRY_TRACES_SAMPLE_RATE` | Vars (`wrangler.jsonc`) | Projeto `cost-12/mycost-worker` | Instrumentação `@sentry/cloudflare` (erros, tracing `0.1` em prod / `1.0` em dev, logs e Cron monitor `mycost-deals-auto-track`), com release automático via `CF_VERSION_METADATA`. |
| `SENTRY_AUTH_TOKEN` | Secret (Build / CI) | Cloudflare Builds → Build variables | Opcional para upload automático de source maps (`@sentry/bundler-plugins/vite` no front-end e `npm run sentry:sourcemaps:worker` no Worker). |

> **Atenção operacional**: no dashboard da Cloudflare, `ADMIN_SECRET` e `APIFY_API_TOKEN` devem ser cadastrados em **Settings → Variables and Secrets (Runtime)**, e **não** apenas em *Builds → Build variables*. Nunca commite `.dev.vars` ou `.env`.

### Comportamento do Build (`vite.config.ts`)

1. **`discoverHtmlInputs`**: descobre arquivos `.html` ignorando `SKIP_DIRS` (`node_modules`, `dist`, `build`, `.git`, `.aistudio`, `.build-outputs`, `public`, `worker`, `migrations`) e dotfiles (incluindo `.github`).
2. **`aisSyncStaticAndImportmapPlugin`**:
   - mantém suporte a `<script type="importmap">` externos;
   - em `closeBundle()`, copia para `dist/` arquivos estáticos não `.html`/`.ts`/`.tsx` fora de `SKIP_DIRS` e `WRAPPER_META_FILES`.
3. **Regra crítica de assets**: `liquid_blur_hero_*.webp` é referenciado via string literal em JS (`<img src="./src/assets/images/...">`) e chega em `dist/src/assets/images/` via `closeBundle()`. `liquid_blur_ambient_*.webp` é empacotado via CSS em `dist/assets/`. `public/favicon.ico` é copiado nativamente pelo Vite para `dist/favicon.ico`.

---

## 3. Anatomia Interna de `index.html`

| Bloco | Linhas aprox. | Responsabilidade |
| --- | --- | --- |
| `<head>` + Pre-paint script | `1–27` | Meta tags SEO/OG/Twitter, `<link rel="canonical">`, `theme-color`, `favicon.ico`, hidratação síncrona do tema (`tsc.theme.v1`) e Google Fonts (`Inter Tight`, `JetBrains Mono`). |
| CSS — Tema base (`editorial`) | `28–2150` | Tokens `:root`, grid responsivo 4/8/12 colunas, superfícies (`data-surface`), componentes, vitrine de achados e media queries (`390px`–`1440px`). |
| CSS — Override (`liquid`) | `2151–3206` | Sobrescritas sob `html[data-theme="liquid"]`: tokens `--lq-*`, glassmorphism, backdrops WebP, orbes e grain SVG. |
| Shell HTML estático | `3207–3273` | Camadas ambientes, header, menu mobile, `<main id="main">`, `<footer id="site-footer">`, `<dialog id="detail-dialog">` e canvases (`#trail-canvas`, `#wipe-canvas`). |
| JS — `I18N` | `3274–3757` | Dicionários `pt-BR` (padrão) e `en-US`. |
| JS — `DATA` | `3758–4172` | Tokens de cor, wordmark, mapas de glifos bitmap (`glyphs` e `glyphsBold`), projetos, baseline GitHub e datasets de fallback (`defaultNotes`, `defaultDeals`). |
| JS — Engine `APP` (IIFE) | `4173–7881` | Estado, storage, debounce de notas, clientes `/api/deals` e `/api/github`, modo visitante vs Admin D1/Apify, gráficos sparkline, canvas e observers (`APP.init()`). |

---

## 4. Backend Edge: Rotas API, D1 e Apify

### Rotas Públicas (`GET` e `HEAD`)

| Método e Rota | Cache | Descrição |
| --- | --- | --- |
| `GET/HEAD /api/health` | `no-store` | Checagem rápida de saúde do Worker. |
| `GET/HEAD /api/deals` | Edge Cache (`s-maxage=300`, `stale-while-revalidate=600`) | Retorna lista completa de produtos curados com ofertas ativas e histórico de preços do D1. Invalidado automaticamente após mutações admin ou Cron. |
| `GET/HEAD /api/github?handle=<user>` | Edge Cache (`s-maxage=3600`, `stale-while-revalidate=7200`) | Proxy cacheado para `api.github.com/users/{handle}` + `/repos?sort=updated&per_page=12`, evitando rate-limit de 60 req/h por IP no navegador. |
| `GET/HEAD /api/image-proxy?url=<cdn>` | Edge Cache (`s-maxage=86400`, `stale-while-revalidate=604800`) | Proxy same-origin restrito a allowlist de CDNs de marketplaces (`mlstatic.com`, `img.olx.com.br`, `media-amazon.com`, `mlcdn.com.br`, etc.), bloqueando SVG e servindo com `CSP: default-src 'none'` (evita quebra de miniaturas sob VPN/uBlock). |
| `POST /api/sentry-tunnel` | Sem cache | Túnel gerenciado (`Sentry.serveTunnelIntegration`) que encaminha envelopes do front-end (`mycost-frontend`) same-origin para o Sentry sem bloqueio por ad-blockers. |

### Rotas Administrativas (`Authorization: Bearer <ADMIN_SECRET>` ou `X-Admin-Secret`)

| Método e Rota | Descrição |
| --- | --- |
| `GET /api/admin/capabilities` | Valida o token admin e informa status de Apify, Webhook, agenda Cron (`0 12 * * *`) e contagem de itens `auto_track`. |
| `GET /api/admin/alerts` | Lista os últimos alertas registrados em `price_alerts` com status de entrega Webhook e cooldown vigente. |
| `POST /api/admin/alerts/test` | Dispara uma notificação de teste para `ALERT_WEBHOOK_URL` (Discord/Telegram/JSON). |
| `POST /api/admin/cron/run` | Executa sob demanda a rotina agendada de re-checagem Apify nos produtos com `auto_track = 1`. |
| `POST /api/admin/parse-link` | Detecta plataforma/condição, canonicaliza URL, tenta extrair metadados OG/JSON-LD e recorre à Apify quando `use_apify: true` ou preço ausente. |
| `POST /api/admin/apify/search` | Busca anúncios em lote via Apify (`OLX`, `Mercado Livre`, `Amazon`, `Shopee`), com filtros de condição, UF e ordenação. |
| `POST /api/admin/maintenance/canonicalize` | Higieniza registros existentes no D1: limpa URLs com tracking, remove textos placeholder legados e aplica `formatSmartTitle` em títulos em caixa baixa. |
| `GET/POST /api/admin/products` | Lista todos os produtos (incluindo inativos) ou cria produto (com opt-in `auto_track`) + ofertas + snapshots iniciais em transação `DB.batch`. |
| `PATCH/DELETE /api/admin/products/:id` | Atualiza metadados/status/veredito/`auto_track` ou remove produto em cascata (`ON DELETE CASCADE`). |
| `POST /api/admin/products/:id/offers` | Adiciona oferta de outra plataforma ao produto e registra snapshot inicial. |
| `POST /api/admin/products/:id/refresh-apify` | Reconsulta ofertas ativas do produto via Apify, registra novos snapshots quando o preço varia, preenche `image_url` ausente e avalia alertas Webhook. |
| `PATCH/DELETE /api/admin/offers/:id` | Edita oferta (gravando snapshot automático quando o preço muda) ou exclui oferta. |
| `POST /api/admin/products/:id/snapshots` / `DELETE /api/admin/snapshots/:id` | Registra ou remove cotações históricas manuais por período (`YYYY-MM-DD`). |

### Schema Cloudflare D1 (`migrations/0001_curated_deals.sql` → `0005_structured_payment_shipping.sql`)

- **`curated_products`**: `id`, `name`, `category` (9 categorias: `Monitores`, `Periféricos`, `Armazenamento`, `PC & Hardware`, `Smartphones`, `Laptops`, `Consoles`, `Bolsas & Cases`, `Mobile/Reposição`), `condition_scope` (`new|used|both`), `status` (`promocao|pesquisando|comprado|arquivado`), `target_price`, `specs`, `pros`, `cons`, `verdict`, `image_url`, `is_featured`, `auto_track` (opt-in Cron 3x/dia), `last_alerted_at`, `last_alerted_price`, `created_at`, `updated_at`.
- **`product_offers`**: `id`, `product_id` (FK cascade), `platform`, `url`, `label`, `condition`, `current_price`, `original_price`, `pix_price`, `installment_price`, `installment_count`, `installment_interest_free`, `shipping_type` (`free|full_prime|paid|pickup|varies`), `shipping_cost`, `pickup_available`, `shipping_info`, `location`, `coupon_code`, `payment_info`, `last_alerted_at`, `last_alerted_price`, `is_active`, `recorded_at`, `created_at`, `updated_at`.
- **`price_snapshots`**: `id`, `product_id` (FK cascade), `offer_id` (FK set null), `platform`, `condition`, `price`, `recorded_at`, `note`, `created_at`.
- **`price_alerts`**: `id`, `product_id` (FK cascade), `offer_id` (FK set null), `alert_type` (`target_reached|price_drop|price_increase|official_promo|test`), `previous_price`, `new_price`, `target_price`, `drop_pct`, `platform`, `url`, `delivered`, `delivery_error`, `created_at`.

### Apify Store Actors (`worker/apify-client.ts`)

| Plataforma | Actor ID |
| --- | --- |
| Mercado Livre | `sourabhbgp~mercadolibre-scraper` |
| OLX | `webdata_labs~olx-brazil-scraper` |
| Amazon | `alfalfa~amazon-product-scraper` |
| Shopee | `lergassy~shopee-scraper` |

---

## 5. Sistema de Temas, Estado e Persistência

### Temas (`document.documentElement.dataset.theme`)
- **`liquid` (padrão)**: dark glassmorphism (`--lq-*`) com backdrops WebP e `fetchpriority="high"` na imagem do hero.
- **`editorial`**: layout suíço/brutalista com `border-radius: 0` e superfícies sólidas (`sodium`, `paper`, `ink`).
- Regras do tema `liquid` usam prefixo `html[data-theme="liquid"]` e devem permanecer **abaixo** do CSS editorial.

### Armazenamento no Navegador

| Storage / Chave | Conteúdo | Observação |
| --- | --- | --- |
| `localStorage["tsc.theme.v1"]` | `"liquid" \| "editorial"` | Lido no pre-paint script (evita FOUC). |
| `localStorage["tsc.lang.v1"]` | `"pt-BR" \| "en-US"` | Idioma da interface. |
| `localStorage["tsc.motion.v1"]` | `boolean` | Respeita `prefers-reduced-motion` por padrão. |
| `localStorage["tsc.github.v1"]` | `{ handle: string }` | Padrão `"cost-12"`. |
| `localStorage["tsc.agenda.v1"]` | `Array<AgendaItem>` | Agenda pessoal local. |
| `localStorage["tsc.notes.v1"]` | `Array<NoteItem>` | Persistência com **debounce de 300 ms** + flush imediato em `blur`, `beforeunload`, `pagehide` e `state.cleanups`. |
| `localStorage["tsc.deals.v2"]` | `Array<DealItem>` | Cache/fallback offline quando `/api/deals` não está disponível. Em produção, a fonte de verdade é o D1. |
| `sessionStorage["tsc.deals.admin_secret"]` | `string` | Token `ADMIN_SECRET` mantido apenas durante a sessão da aba (nunca salvo em `localStorage`). |

### Ciclo de Renderização e Memória (`state.cleanups`)
`toggleLanguage()` chama `renderAll()`, que substitui `#main` e `#site-footer` após drenar `state.cleanups`. Todo listener global (`window`/`document`), observer ou timer criado nas funções `init*Section()` ou `setupObservers()` **deve** registrar seu teardown em `state.cleanups.push(...)`.

---

## 6. Segurança e Sanitização

- **HTTP Security Headers** (`public/_headers` + `worker/security.ts`): respostas estáticas recebem cabeçalhos de segurança diretamente na borda via `dist/_headers` (além de cache imutável em `/assets/*`), e todas as respostas da API recebem `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: SAMEORIGIN` e `Permissions-Policy: camera=(), microphone=(), geolocation=()`.
- **CORS restrito**: `ALLOWED_ORIGIN` aceita múltiplas origens separadas por vírgula e responde sempre com uma única origem válida + `Vary: Origin`.
- **Autenticação Admin**: validação de `ADMIN_SECRET` via digest SHA-256 + `crypto.subtle.timingSafeEqual` (sem suporte a segredo via query string).
- **Proteção SSRF (`worker/link-parser.ts`)**: `parsePublicLinkMetadata` permite apenas `http:`/`https:`, bloqueia IPs privados/loopback/link-local e limita o corpo HTML lido a 256 KB.
- **Sanitização no cliente (`index.html`)**:
  - todo texto interpolado em `innerHTML` deve passar por `esc()`;
  - toda URL externa/miniatura passa por `safeUrl()`, que valida com `new URL()` e rejeita esquemas não `http:`/`https:` (`javascript:`, `data:`, `vbscript:`).

---

## 7. Procedimentos Comuns de Manutenção

### Bookmarklet de 1 Clique (`?import_deal=`) e Planilha Google Sheets
- **Captura no navegador logado (`🔖 Bookmarklet` no painel Admin):** como Amazon BR, Mercado Livre, KaBuM! e Magalu exibem foto HD, preço no PIX e frete exato apenas para o CEP logado do usuário, o bookmarklet lê o DOM da aba aberta e redireciona para `/?import_deal=<base64url-json>#achados` (zero credenciais no favorito, 100% imune a `connect-src` CSP). O banner de importação permite preencher o formulário de novo produto ou anexar diretamente como `+ Loja` em um item existente.
- **Exportação e Google Sheets (`Exportar CSV (Sheets)` + `Planilha Sheets ↗`):** o painel Admin exporta todas as ofertas estruturadas (PIX, parcelado, frete pago, total com frete e retirada) em CSV UTF-8 BOM pronto para `Arquivo → Importar` na planilha `MyCost — Curadoria, Preços & Histórico` (abas `Resumo`, `Ofertas` e `Historico` com fórmulas BRL e gráfico comparativo).

### Higienizar registros legados no Cloudflare D1
1. No site em produção, abra **Achados → Admin**, informe `ADMIN_SECRET` e clique em **Desbloquear Admin**.
2. Clique em **Higienizar D1** (`POST /api/admin/maintenance/canonicalize`) para normalizar URLs com parâmetros de tracking (incluindo `?lis=` na OLX), preencher UF de anúncios OLX, promover miniaturas `thumbs120x120` → `thumbs700x500`, sanitizar `?` de emojis em `specs`, limpar textos placeholder e padronizar siglas de hardware nos títulos.

### Aplicar nova migration no D1
1. Crie `migrations/0002_<descricao>.sql`.
2. Teste localmente com `npm run db:migrate:local` e valide no Worker (`npm run worker:dev`).
3. Em produção, aplique via `npm run db:migrate:remote` (ou `cf d1 query` / `cf d1 migrations list`).

### Substituir backdrops do tema `liquid`
1. Comprima as imagens em WebP (`cwebp -q 82 origem.jpg -o src/assets/images/destino.webp`).
2. Atualize os caminhos em `.liquid-backdrop-img` (CSS) e `.hero-liquid-img` (`renderAll()`).
3. Rode `npm run build` e confirme presença em `dist/assets/` e `dist/src/assets/images/`.

### Adicionar projetos ou atualizar i18n
- Projetos vivem em `DATA.projects` (`category`: `"web" | "cloud" | "desktop" | "linux"`) com campos `summaryPt/En` e `highlightsPt/En`.
- Traduções em `I18N["pt-BR"]` e `I18N["en-US"]` devem manter a mesma estrutura de chaves e assinaturas de funções.

---

## 8. Governança (GitHub Issues) e Limitações Conhecidas

O acompanhamento evolutivo do projeto é gerido via **GitHub Issues** (`cost-12/mycost`):

- **Milestone `v1.1` (Concluído — `#1` a `#5`)**: higienização D1, Cron Apify opt-in com Webhook Discord/Telegram e cooldown, comparação lado a lado (2–3 produtos), exportação JSON, debounce em `#notas` e higiene estrutural.
- **Milestone `v1.2` (`#6` a `#11`)**: botão de 1 clique para ativar/desativar notificações de preço por produto + filtro `Monitorados (Cron)`, sparkline com *carry-forward* por loja e deltas `%` isolados por plataforma, miniaturas OLX `thumbs700x500` em moldura dark glass, specs estruturadas em tópicos sem `?`, enriquecimento OLX (`?lis=`, UF automática, siglas de hardware) e ordenação da vitrine/scroll-spy.
- **Cobertura de `npm run lint`**: valida TypeScript de `vite.config.ts` e `worker/*.ts`, mas o JavaScript inline de `index.html` não é checado pelo `tsc` (validar via build + parser de scripts/browser).
- **Fontes externas**: `Inter Tight` e `JetBrains Mono` dependem de `fonts.googleapis.com` (com fallback automático para fontes de sistema offline).

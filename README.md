# Documentação Técnica de Manutenção

Documentação voltada exclusivamente à manutenção, operação de build, arquitetura interna, persistência de estado e pontos de atenção técnicos do repositório.

---

## 1. Visão Geral da Arquitetura

O projeto é uma aplicação front-end estática **monolítica em arquivo único** (`index.html`), implementada em **HTML5, CSS3 e JavaScript puro (ES2022+, `"use strict"`)**, sem frameworks de runtime e sem backend próprio. O **Vite 8** atua apenas como servidor de desenvolvimento e empacotador estático em modo MPA (`appType: 'mpa'`, `base: './'`).

### Estrutura do Repositório

| Caminho | Função técnica |
| --- | --- |
| `index.html` | Monólito da aplicação (~5.979 linhas): pre-paint script, CSS completo (2 temas), shell HTML, dicionário i18n, dados estáticos e engine JS (`APP`). |
| `vite.config.ts` | Configuração do Vite + plugin customizado `aisSyncStaticAndImportmapPlugin` responsável por importmaps e cópia de assets estáticos no build. |
| `package.json` | Scripts de execução, build e checagem de tipos (`tsc --noEmit`). |
| `tsconfig.json` | Configuração TypeScript restrita exclusivamente a `vite.config.ts`. |
| `metadata.json` | Metadados de provisionamento/plataforma (`name`, `description`, `majorCapabilities`). |
| `src/assets/images/` | Imagens JPEG (1376×768) usadas como backdrop no tema `liquid` (`liquid_blur_ambient_*.jpg` e `liquid_blur_hero_*.jpg`). |
| `public/favicon.ico` | Favicon estático (duplicado na raiz e em `dist/`; arquivo PNG 512×512 com extensão `.ico`). |
| `index.css` | Arquivo vazio (0 bytes), não referenciado por `index.html`. |
| `dist/` | Saída de build estático gerada por `vite build`. |

---

## 2. Ambiente, Scripts e Pipeline de Build

### Pré-requisitos
- Node.js (compatível com Vite 8 / `@types/node` 22) ou Bun.

### Scripts (`package.json`)

```bash
npm run dev      # Sobe Vite dev server em 0.0.0.0:3000
npm run build    # Gera bundle estático em dist/
npm run preview  # Serve dist/ localmente para validação de produção
npm run lint     # Executa tsc --noEmit (valida apenas vite.config.ts)
```

> **Hooks automáticos**: `predev`, `prebuild` e `prelint` executam `[ -d node_modules/.bin ] || bun install || npm install` caso `node_modules/.bin` não exista.

### Comportamento do Build (`vite.config.ts`)

1. **Descoberta de entradas (`discoverHtmlInputs`)**: percorre o repositório procurando arquivos `.html` (ignorando `SKIP_DIRS`: `node_modules`, `dist`, `build`, `.git`, `.aistudio`, `.build-outputs`, `public`). `index.html` é registrado sob a chave `main`.
2. **Plugin `aisSyncStaticAndImportmapPlugin`**:
   - **`resolveId` / `rollupOptions.external`**: lê blocos `<script type="importmap">` nos HTMLs e marca especificadores mapeados como externos no Rollup.
   - **`transformIndexHtml` (`order: 'post'`)**: move blocos `importmap` para o início do `<head>` (`hoistImportmapsFirst`).
   - **`closeBundle()`**: percorre a raiz do projeto e copia para `dist/` todo arquivo que não seja `.html`, `.ts`, `.tsx`, dotfile, `SKIP_DIRS` ou `WRAPPER_META_FILES` (`package.json`, locks, `tsconfig.json`, `metadata.json`, `vite.config.*`), caso ainda não exista no destino.
3. **Regra crítica de assets**: as imagens de `src/assets/images/` são referenciadas por caminho relativo literal no CSS (`url("./src/assets/images/...")`) e no HTML (`<img src="./src/assets/images/...">`) sem import ES. Elas chegam em `dist/` **exclusivamente** por causa do `closeBundle()`. Alterar ou remover esse hook quebra o carregamento das imagens em produção.
4. **Configurações adicionais**: `build.assetsInlineLimit: 0` (desabilita inline em data URI) e `optimizeDeps.noDiscovery: true`.

---

## 3. Anatomia Interna de `index.html`

O arquivo segue uma divisão fixa por blocos de linha:

| Bloco | Linhas aprox. | Responsabilidade |
| --- | --- | --- |
| `<head>` + Pre-paint script | `1–19` | Meta tags, hidratação síncrona do tema via `localStorage["tsc.theme.v1"]` (evita FOUC) e importação das fontes Google (`Inter Tight` e `JetBrains Mono`). |
| CSS — Tema base (`editorial`) | `20–1860` | Tokens `:root`, grid responsivo de 4/8/12 colunas, superfícies (`data-surface`), componentes e media queries (`390px`, `768px`, `1024px`, `1200px`, `1440px`). |
| CSS — Override (`liquid`) | `1861–2807` | Sobrescritas sob `html[data-theme="liquid"]`: tokens `--lq-*`, glassmorphism (`backdrop-filter`), orbes animados, grain SVG inline e backdrops. |
| Shell HTML estático | `2809–2867` | Camadas ambientes, header (3 zonas), menu overlay mobile, `<main id="main">` (vazio no SSR/HTML), `<footer id="site-footer">`, `<dialog id="detail-dialog">` e canvases (`#trail-canvas`, `#wipe-canvas`). |
| JS — `I18N` | `2875–3300` | Dicionários `pt-BR` (default) e `en-US` com textos e funções interpoladoras. |
| JS — `DATA` | `3305–3637` | Tokens de cor, wordmark, mapas de glifos bitmap (`glyphs` e `glyphsBold`), catálogo de projetos, baseline do GitHub e datasets iniciais (`defaultNotes`, `defaultDeals`). |
| JS — Engine `APP` (IIFE) | `3642–5975` | Estado global, storage, scheduler `rAF`, renderização DOM, canvas, CRUDs, integração GitHub e observers. Inicializado em `DOMContentLoaded` via `APP.init()`. |

---

## 4. Sistema de Temas, Superfícies e CSS

### Temas (`document.documentElement.dataset.theme`)
- **`liquid` (padrão)**: dark mode com glassmorphism (`--lq-*`), ativa `.liquid-stage`, `.liquid-grain` e `.hero-liquid-stage`.
- **`editorial`**: layout suíço/brutalista com `border-radius: 0` global (`*, *::before, *::after`), alternância de superfícies sólidas (`sodium`, `paper`, `ink`).

> **Manutenção de CSS**: regras do tema `liquid` dependem de especificidade com prefixo `html[data-theme="liquid"]` e devem permanecer **abaixo** das regras base do tema editorial no bloco `<style>`.

### Superfícies Reativas (`data-surface`)
As seções definem `data-surface="sodium" | "paper" | "ink"`. Em `setupObservers()`, o listener de `scroll` (`syncScroll`) inspeciona `getBoundingClientRect()` das seções e propaga o `data-surface` ativo para `#site-header` e `#top-btn`, além de sincronizar `aria-current="location"` nos links de navegação.

### Controle de Movimento
- Controlado por `state.motionOn`, refletido na classe `html.motion-on` e respeitando `prefers-reduced-motion: reduce` na inicialização (quando não há preferência salva).
- Mudanças disparam os eventos customizados no `window`:
  - `hub:motionchange` (`detail: { on: boolean }`)
  - `hub:themechange` (`detail: { theme: "liquid" | "editorial" }`)

---

## 5. Estado, Persistência e Schema de `localStorage`

Todo estado em memória reside no objeto `state` dentro da IIFE `APP`. Leituras e escritas usam `storageGet(key, fallback)` e `storageSet(key, val)` (com `JSON.parse`/`JSON.stringify` protegidos por `try/catch`).

### Chaves Persistidas (`KEYS`)

| Chave | Tipo / Schema | Padrão / Fallback |
| --- | --- | --- |
| `tsc.theme.v1` | `"liquid" \| "editorial"` | `"liquid"` |
| `tsc.lang.v1` | `"pt-BR" \| "en-US"` | `"pt-BR"` |
| `tsc.motion.v1` | `boolean` | `!prefersReduce` |
| `tsc.github.v1` | `{ handle: string }` | `{ handle: "cost-12" }` (migra legado `"thiagosilvacosta"`) |
| `tsc.agenda.v1` | `Array<{ id, title, date, time, category, done }>` | `defaultAgendaItems()` (datas relativas via `isoDateOffset`) |
| `tsc.notes.v1` | `Array<{ id, title, tag, pinned, updatedAt, body }>` | `DATA.defaultNotes` |
| `tsc.deals.v1` | `Array<{ id, name, category, price, status, specs, pros, cons, verdict, url }>` | `DATA.defaultDeals` |

### Diretriz de Evolução de Schema
Ao alterar campos obrigatórios de `agenda`, `notes` ou `deals`, faça uma das opções:
1. Adicionar rotina de normalização/migração na inicialização de `state` (seguindo o padrão usado em `state.github`); ou
2. Incrementar a versão da chave em `KEYS` (ex.: `.v2`) se a quebra de compatibilidade for intencional.

---

## 6. Ciclo de Renderização, Memória e Animações

### Re-renderização e Prevenção de Memory Leaks (`state.cleanups`)
A troca de idioma (`toggleLanguage()`) invoca `renderAll()`, que substitui integralmente o `innerHTML` de `#main` e `#site-footer`. Antes da reconstrução, `renderAll()` drena o array `state.cleanups`.

**Regra obrigatória de manutenção**: todo listener anexado a `window`/`document`, `IntersectionObserver`, `ResizeObserver`, `setInterval` ou `setTimeout` criado dentro de qualquer função `init*Section()` ou `setupObservers()` **deve** registrar sua rotina de teardown em `state.cleanups.push(() => ...)`.

### Loop de Animação Compartilhado (`motion`)
- Gerencia um único `requestAnimationFrame` para múltiplos assinantes (`motion.add(fn)` / `motion.remove(fn)`).
- Pausa automaticamente quando `document.visibilityState === "hidden"` e retoma ao voltar à aba.
- Exceções lançadas por um callback removem apenas o assinante com falha do `Set`.

### Subsistema de Canvas e Bitmap
- **Glifos (`layoutGlyphLines`, `svgBitmapText`)**: grade de 9 linhas de altura; no modo padrão mescla células adjacentes horizontalmente para reduzir nós `<rect>`. Com `perCell: true` (usado no logo do header), emite um `<rect>` por célula com `data-gx`/`data-gy` para animação jitter no `mouseenter`.
- **`#hero-canvas` (`initHeroCanvas`)**: morph de partículas com easing `cubicBezier`, repulsão por ponteiro, ciclo automático (`3600 + morphDuration` ms), pausado fora da viewport via `IntersectionObserver` e redimensionado via `ResizeObserver` com DPR limitado a `2`.
- **`#wipe-canvas` (`playWipe`)**: transição diagonal em 2 etapas (220 ms entrada + callback `onFull` + 220 ms saída). Ignorada quando `state.motionOn === false`.
- **`#trail-canvas` (`initTrail`)**: ativo apenas em `(pointer: fine)`, fila circular de no máximo 12 células com TTL de 380 ms. No tema `editorial`, suprime o rastro sobre superfícies `data-surface="ink"`.

---

## 7. Integrações Externas e Segurança

### GitHub REST API (`syncGitHubProfile`)
- **Endpoints**:
  - `GET https://api.github.com/users/{handle}`
  - `GET https://api.github.com/users/{handle}/repos?sort=updated&per_page=12`
- **Execução**: disparada automaticamente uma vez no `APP.init()` (`persist: false`) e sob demanda no formulário do hub (`persist: true`).
- **Fallback**: em caso de erro de rede, HTTP != 2xx ou rate-limit da API pública (60 req/h por IP sem token), limpa `liveProfile`/`liveRepos` e exibe `DATA.githubBaseline`.

### Sanitização de DOM e URLs
- Toda renderização dinâmica usa template literals atribuídos a `innerHTML`.
- **Regra obrigatória**: qualquer string proveniente de estado editável, formulários ou resposta da API do GitHub deve passar por `esc()` antes de ser interpolada no HTML.
- Links de ofertas passam por `safeUrl()`, que prefixa `https://` quando a URL não inicia com `http://` ou `https://`.
- Busca textual usa `normText()` (`normalize("NFD")` + remoção de `\p{Diacritic}` + `toLowerCase()`).

---

## 8. Procedimentos Comuns de Manutenção

### Adicionar ou editar projetos
1. Edite o array `DATA.projects` em `index.html`.
2. Mantenha `category` dentro do conjunto suportado: `"web" | "cloud" | "desktop" | "linux"` (mapeado em `CAT_COLORS`, `weaves` em `initProjectsSection` e `I18N[lang].projects.categories`).
3. Preencha obrigatoriamente `summaryPt`, `summaryEn`, `highlightsPt` e `highlightsEn` para manter paridade entre `pt-BR` e `en-US`.

### Atualizar textos e traduções (i18n)
1. Edite ambos os objetos `I18N["pt-BR"]` e `I18N["en-US"]` mantendo exatamente a mesma árvore de chaves e assinaturas de funções (`countLabel`, `syncedOk`, `stats`, `autosavedAt`).
2. Atenção: chaves de categoria da agenda (`"Código"`) e tags de notas (`DATA.noteTags`) funcionam como identificadores internos em mapas de cor (`AGENDA_CAT_COLORS`, `tagColor`) e em itens já salvos no `localStorage`. Evite renomear a chave interna sem migração; altere apenas o label traduzido quando aplicável.

### Alterar o wordmark ou textos do `#hero-canvas`
1. `DATA.wordmark` e `I18N[lang].hero.cycle` são renderizados usando `DATA.glyphs` / `DATA.glyphsBold`.
2. Verifique se **todos os caracteres** existem no mapa correspondente (`glyphsBold` contém apenas um subconjunto de caracteres; caracteres ausentes caem em `glyphs` ou em espaço `" "`, e caracteres acentuados não são suportados).
3. Respeite o limite de colunas da grade em `getTargetLayout`: `totalCols = 47` (desktop) e `totalCols = 25` (mobile).

### Adicionar ou substituir imagens de backdrop
1. Coloque os arquivos em `src/assets/images/`.
2. Atualize os caminhos em `.liquid-backdrop-img` (CSS) e/ou `.hero-liquid-img` (HTML gerado em `renderAll()`).
3. Execute `npm run build` e confirme que `aisSyncStaticAndImportmapPlugin` copiou os novos arquivos para `dist/src/assets/images/`.

---

## 9. Pontos de Atenção e Dívidas Técnicas Conhecidas

- **Cobertura parcial do `lint`**: `npm run lint` (`tsc --noEmit`) verifica apenas `vite.config.ts` (`tsconfig.json` não inclui nem valida o JavaScript inline de `index.html`). Mudanças no JS devem ser validadas manualmente em `npm run dev` / `npm run preview` e console do navegador.
- **Dependência e metadados legados**: `package.json` mantém `"name": "pixel-tech-conference"` e declara `@google/genai` em `dependencies` (e `metadata.json` declara `MAJOR_CAPABILITY_SERVER_SIDE_GEMINI_API`), embora o runtime atual não importe nem utilize o SDK do Gemini.
- **Arquivo CSS órfão**: `index.css` na raiz está vazio e não é carregado; pode ser removido ou utilizado caso haja futura refatoração para extrair `<style>` do `index.html`.
- **Auto-save sem debounce nas notas**: os inputs inline em `renderNotes()` executam `JSON.stringify` + `localStorage.setItem` a cada evento `input`. Caso o volume de notas cresça, recomenda-se aplicar debounce na persistência.
- **Ausência de `.gitignore`**: o repositório não possui `.gitignore` configurado; tome cuidado para não commitar `node_modules/` ou artefatos indesejados de `dist/`.
- **Duplicação de `favicon.ico`**: o mesmo arquivo PNG 512×512 (~218 KB) existe na raiz, em `public/favicon.ico` e em `dist/favicon.ico`. Caso o ícone seja atualizado, substitua todas as cópias (ou centralize em `public/` e ajuste a cópia em `vite.config.ts`).
- **Fontes externas sem fallback self-hosted**: `Inter Tight` e `JetBrains Mono` dependem de `fonts.googleapis.com`; em ambientes offline há fallback automático para fontes de sistema (`Helvetica Neue`, `system-ui`, `ui-monospace`).

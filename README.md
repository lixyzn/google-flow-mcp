# google-flow-mcp

MCP server para gerar e gerenciar imagens no [Google Flow](https://flow.google.com/) usando uma sessão persistente do Playwright (ou CDP no Chrome do usuário).

## Destaques

- **Tudo-em-um (`flow_generate_image`)**: abre/cria projeto, configura modelo, proporção, resolução, quantidade e raciocínio, sobe imagens de referência, gera e salva os arquivos localmente em uma única chamada.
- **Modelos**: suporte a seleção de modelo (`Nano Banana 3`, `Nano Banana 2.1`, `Nano Banana 2 Lite`, etc.) via parâmetro `model`.
- **14 proporções (`aspectRatio`)**: `1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `21:9`, `3:2`, `2:3`, `4:5`, `5:4`, `4:1`, `1:4`, `8:1`, `1:8` (além de aliases como `landscape`, `portrait`, `square`, `cinema`, `stories`, `instagram`, `banner`).
- **Resolução & Download**: `1K` e `2K` direto nas configurações de geração, ou `4K` / `downloadFullRes: true` para download em alta resolução.
- **Headless por padrão**: o browser não rouba foco durante o uso pelo agente. Defina `FLOW_HEADLESS=false` ou passe `headless=false` nas tools para abrir visível (login/debug).
- **Sessão persistente**: perfil em `~/.google-flow-mcp-profile` (ou `FLOW_PROFILE_DIR`).

## Ferramentas

| Tool | Descrição |
|------|-----------|
| `flow_status` | Status da sessão (URL, login, projeto ativo, pill de configurações e contagem de imagens). Aceita `openIfNeeded`. |
| `flow_open` | Abre/navega no Flow. `headless` default `true` (env `FLOW_HEADLESS`). |
| `flow_wait_for_login` | Aguarda login manual. Default `headless=false` para o usuário ver a página. |
| `flow_generate_image` | Gera e salva imagem(ns) com `prompt`, `model`, `aspectRatio`, `resolution` (`1K`/`2K`/`4K`), `count` (1-4), `reasoning`, `referenceImages`, `downloadFullRes`, `filenamePrefix`, `projectUrl`. |
| `flow_configure_settings` | Ajusta `model`, `aspectRatio`, `resolution` (`1K`/`2K`), `count` (1-4) e `reasoning` sem gerar. |
| `flow_upload_reference` | Sobe imagens de referência locais no projeto atual (via botão `+` -> `Fazer upload de mídia`). |
| `flow_download` | Baixa a imagem gerada mais recente (ou por `index`) em `1K`, `2K` ou `4K`. |
| `flow_list_outputs` | Lista as imagens salvas no diretório de saída (`./output` por padrão). |
| `flow_delete_old_projects` | Exclui projetos antigos em massa no dashboard do Flow (`keepLatest`, `maxDelete`, `dryRun`). |
| `flow_inspect` | Inspeção/debug da UI do Flow (controles visíveis, URL, screenshot opcional). |
| `flow_browser_action` | Ação de baixo nível no browser (`click_text`, `click_selector`, `fill`, `press_key`, `wait`, `screenshot`). |
| `flow_close` | Fecha/desconecta o browser da sessão. |

## Exemplo de uso (`flow_generate_image`)

```json
{
  "prompt": "a minimal studio photo of a matte black coffee mug on concrete",
  "model": "Nano Banana 3",
  "aspectRatio": "16:9",
  "resolution": "2K",
  "count": 2,
  "referenceImages": ["D:/refs/style.png"]
}
```

## Variáveis de ambiente

| Variável | Default | Descrição |
|----------|---------|-----------|
| `FLOW_URL` | `https://flow.google.com/` | URL base do Flow. |
| `FLOW_CDP_URL` | `http://127.0.0.1:9222` | Chrome CDP (se disponível, tem prioridade). |
| `FLOW_PROFILE_DIR` | `~/.google-flow-mcp-profile` | Perfil persistente do Playwright. |
| `FLOW_OUTPUT_DIR` | `./output` (na pasta do MCP) | Diretório padrão de downloads. |
| `FLOW_HEADLESS` | `true` | `false` para abrir browser visível por padrão. |

## Instalação

```bash
cd D:\mcp\google-flow-mcp
npm install
npx playwright install chromium
```

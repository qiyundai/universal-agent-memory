import seedPrompt from '../../integrations/windows-onboarding/seed-prompt.txt'
import { copyTextPath, guidedSetupPrompt, terminalSetup } from './connect-setup'
import { copyControl, document, html, vaultUrl, type SignOut } from './views'
import { windowsDownloadPath } from './windows-download'

type OnboardingOptions = { signOut?: SignOut; preview?: boolean; headingId?: string; heading?: string }

function vaultPreview() {
  return `<figure class="onboarding-preview" role="img" aria-label="Example memory space showing a file list and an open Markdown note." data-visual>
    <div class="onboarding-preview-frame" aria-hidden="true">
      <div class="onboarding-preview-top">
        <strong>Example memory space</strong>
        <span>Memory Vault</span>
      </div>
      <div class="onboarding-preview-workspace">
        <div class="onboarding-preview-files">
          <strong>Files</strong>
          <ul>
            <li class="onboarding-preview-selected">Project notes</li>
            <li>Decisions</li>
            <li>Next steps</li>
          </ul>
        </div>
        <div class="onboarding-preview-note">
          <span class="identifier">notes/project.md</span>
          <strong class="onboarding-preview-title">Project notes</strong>
          <p>Keep the quick-start guide to one page.</p>
          <p>Use the same example across the guide and the demo.</p>
        </div>
      </div>
    </div>
  </figure>`
}

export function onboardingLayout(title: string, content: string, {
  signOut = false, preview = false, headingId = 'onboarding-title', heading = title,
}: OnboardingOptions = {}): string {
  return document(title, `<main id="main" class="onboarding-view${preview ? ' onboarding-view-paired' : ''}">
    <section class="onboarding-intro" aria-labelledby="${html(headingId)}" data-enter>
      <div class="onboarding-layout">
        <div class="onboarding-content stack">
          <h1 id="${html(headingId)}">${html(heading)}</h1>
          ${content}
        </div>
        ${preview ? vaultPreview() : ''}
      </div>
    </section>
  </main>`, signOut)
}

export function signupPage(email: string, csrf: string, signOut: SignOut) {
  return onboardingLayout('Create your vault', `<p class="onboarding-lead">Start with a private memory space for your notes and decisions.</p>
    <p class="quiet">Signed in as ${html(email)}</p>
    <form class="onboarding-actions" action="/vault/signup" method="post" aria-labelledby="signup-title">
      <input type="hidden" name="csrf" value="${html(csrf)}">
      <button class="button button-primary" type="submit">Create vault</button>
    </form>`, { signOut, preview: true, headingId: 'signup-title' })
}

export function connectPage(endpoint: string, { id: space, title: spaceName }: { id: string; title: string }, run: string, signOut: SignOut) {
  const seedCommand = seedPrompt.replace('{{RUN_ID}}', run)
    .replace('{{SOURCE}}', 'Identify your current assistant by name.')
    .replace('If the space is ambiguous, ask me to select it before writing.', `The intended space ID is ${space}. If the connection grants a different space, stop before writing.`)
  const setupPrompt = guidedSetupPrompt(endpoint, space, new URL(vaultUrl({ space, view: 'connect' }), endpoint).href)
  const nextCommand = `${vaultUrl({ space, view: 'connect' })}&seed=${crypto.randomUUID()}#seed-memory`
  return document('Connect UAM', `<main id="main" class="onboarding-view onboarding-connect" data-enter>
    <header class="onboarding-connect-header">
      <div class="stack-tight">
        <h1>Connect UAM</h1>
        <p class="onboarding-lead">Connect assistants to <strong>${html(spaceName)}</strong>.</p>
      </div>
      <a href="${html(vaultUrl({ space }))}" class="button">Open your vault</a>
    </header>
    <section class="onboarding-step stack" aria-labelledby="connect-assistant">
      <div class="stack-tight">
        <h2 id="connect-assistant">Connect an assistant</h2>
        <p>On Windows, the wizard finds installed assistants and guides you through sign-in. For browser setup, choose guided or manual setup.</p>
      </div>
      <div><a class="button button-primary" href="${windowsDownloadPath}" download>Download Windows wizard</a></div>
      <details class="connect-disclosure">
        <summary>Guided setup with ChatGPT or Claude</summary>
        <div class="connect-disclosure-body stack">
          <p>Paste this into a chat. The assistant can handle supported steps and guide you through the rest.</p>
          <div class="row connect-copy-actions">
            ${copyControl('uam-guided-prompt', 'Copy guided setup prompt', true)}
            <a class="button button-quiet" href="https://chatgpt.com/" target="_blank" rel="noopener">Open ChatGPT</a>
            <a class="button button-quiet" href="https://claude.ai/new" target="_blank" rel="noopener">Open Claude</a>
          </div>
          <div class="field">
            <label for="uam-guided-prompt">Guided setup prompt</label>
            <textarea class="input editor" id="uam-guided-prompt" rows="8" readonly>${html(setupPrompt)}</textarea>
          </div>
        </div>
      </details>
      <details class="connect-disclosure">
        <summary>Manual setup</summary>
        <div class="connect-disclosure-body stack">
          <div class="field">
            <label for="mcp-url">MCP server URL</label>
            <div class="onboarding-endpoint-field">
              <input class="input" id="mcp-url" type="url" value="${html(endpoint)}" readonly
                autocapitalize="none" autocorrect="off" spellcheck="false">
              ${copyControl('mcp-url', 'Copy server URL')}
            </div>
          </div>
          <div class="connect-client-list">
            <details class="connect-disclosure">
              <summary>ChatGPT</summary>
              <div class="connect-disclosure-body stack-tight">
                <ol class="connect-steps stack-tight">
                  <li>Open Plugins on a computer in a workspace with custom MCP access.</li>
                  <li>Choose <strong>+ → Add custom MCP server</strong>. Name it <strong>UAM</strong>, paste the server URL, and choose <strong>OAuth</strong>.</li>
                  <li>Choose <strong>Create as a plugin</strong>, install it, and approve access.</li>
                </ol>
                <div><a href="https://chatgpt.com/plugins" class="button">Open ChatGPT Plugins</a></div>
              </div>
            </details>
            <details class="connect-disclosure">
              <summary>Claude</summary>
              <div class="connect-disclosure-body stack-tight">
                <p>In Claude’s Connectors, add a custom connector with the server URL. Choose <strong>OAuth</strong> and <strong>Automatic registration</strong>, then approve access.</p>
                <div><a href="https://claude.ai/customize/connectors" class="button">Open Claude Connectors</a></div>
              </div>
            </details>
            <details class="connect-disclosure">
              <summary>Codex</summary>
              <div class="connect-disclosure-body">
                <p>In <strong>Settings → MCP servers</strong>, add the URL as <strong>Streamable HTTP</strong>, then select <strong>Authenticate</strong>. In Codex CLI, run <code>codex mcp login uam</code> after adding the server.</p>
              </div>
            </details>
            <details class="connect-disclosure">
              <summary>Terminal commands</summary>
              <div class="connect-disclosure-body stack">
                <p>For Codex and Claude Code, run the command for your shell, then approve access in your browser.</p>
                ${terminalSetup(endpoint).map(({ id, label, command }) => `<div class="stack-tight">
                  <h3 id="${id}-label">${label}</h3>
                  <pre class="setup-code" tabindex="0" role="region" aria-labelledby="${id}-label"><code id="${id}-command">${html(command)}</code></pre>
                  <div class="setup-copy">${copyControl(`${id}-command`, `Copy ${label} command`)}</div>
                </div>`).join('')}
              </div>
            </details>
          </div>
        </div>
      </details>
    </section>
    <section class="onboarding-step stack" aria-labelledby="seed-memory">
      <div class="stack-tight">
        <h2 id="seed-memory">Seed and verify</h2>
        <p>After granting <strong>Read and write</strong> access, paste the command into a fresh chat. The assistant adds and verifies memories in this space.</p>
      </div>
      <div class="row connect-copy-actions">
        ${copyControl('uam-seed-prompt', 'Copy seed command', true)}
        <a class="button button-quiet" href="${html(nextCommand)}">New command for another assistant</a>
      </div>
      <details class="connect-disclosure">
        <summary>View seed command</summary>
        <div class="connect-disclosure-body field">
          <label for="uam-seed-prompt">Seed command</label>
          <textarea class="input editor" id="uam-seed-prompt" rows="8" readonly>${html(seedCommand)}</textarea>
          <p class="quiet">Reuse the same command to resume an interrupted seed.</p>
        </div>
      </details>
      <details class="connect-disclosure">
        <summary>Read-only check and more options</summary>
        <div class="connect-disclosure-body stack">
          <div class="field">
            <label for="uam-verification-prompt">Read-only test prompt</label>
            <textarea class="input editor" id="uam-verification-prompt" rows="3" readonly>Use UAM to tell me which memory space this connection can access and whether it contains any notes. Report only the space name and whether it is empty. Do not create or change anything.</textarea>
          </div>
          <div class="setup-copy">${copyControl('uam-verification-prompt', 'Copy test prompt')}</div>
          <div class="row">
            <a class="button button-quiet" href="${html(vaultUrl({ space, view: 'import' }))}">Import memories</a>
            <a class="button button-quiet" href="${html(vaultUrl({ space, view: 'instructions' }))}">Memory instructions</a>
          </div>
        </div>
      </details>
    </section>
  </main><script src="${copyTextPath}?v=2" defer></script>`, signOut)
}

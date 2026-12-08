import { copyTextPath, terminalSetup } from './connect-setup'
import { document, html, type SignOut } from './views'

type OnboardingOptions = { signOut?: SignOut; preview?: boolean; headingId?: string; heading?: string }

function vaultPreview() {
  return `<figure class="onboarding-preview" role="img" aria-label="Example project in Memory Vault, showing a file list and an open Markdown note." data-visual>
    <div class="onboarding-preview-frame" aria-hidden="true">
      <div class="onboarding-preview-top">
        <strong>Example project</strong>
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
  return onboardingLayout('Create your vault', `<p class="onboarding-lead">Start a private Markdown vault for your project notes and decisions.</p>
    <p class="quiet">Signed in as ${html(email)}</p>
    <form class="onboarding-actions" action="/vault/signup" method="post" aria-labelledby="signup-title">
      <input type="hidden" name="csrf" value="${html(csrf)}">
      <button class="button button-primary" type="submit">Create vault</button>
    </form>`, { signOut, preview: true, headingId: 'signup-title' })
}

function copyControl(target: string, label: string) {
  return `<button class="button" type="button" command="--copy" commandfor="${html(target)}" hidden>${html(label)}</button><span class="copy-status quiet" role="status"></span>`
}

export function connectPage(endpoint: string, signOut: SignOut) {
  return document('Connect UAM', `<main id="main" class="onboarding-view onboarding-connect" data-enter>
    <header class="onboarding-connect-header">
      <div class="stack-tight">
        <h1>Connect UAM</h1>
        <p class="onboarding-lead">Give an assistant access to a project in your private Markdown vault.</p>
      </div>
      <a href="/vault" class="button">Open your vault</a>
    </header>
    <div class="field onboarding-endpoint">
      <label for="mcp-url">MCP server URL</label>
      <div class="onboarding-endpoint-field">
        <input class="input" id="mcp-url" type="url" value="${html(endpoint)}" readonly
          autocapitalize="none" autocorrect="off" spellcheck="false">
        ${copyControl('mcp-url', 'Copy server URL')}
      </div>
    </div>
    <div class="onboarding-workflows">
      <section class="onboarding-step stack" aria-labelledby="connect-chatgpt">
        <h2 id="connect-chatgpt">ChatGPT</h2>
        <ol class="connect-steps stack-tight">
          <li>On a computer, open ChatGPT Plugins in a workspace with custom MCP access.</li>
          <li>Choose <strong>+ → Add custom MCP server</strong>. Name it <strong>UAM</strong>, paste the server URL, and choose <strong>OAuth</strong>.</li>
          <li>Select <strong>Create as a plugin</strong>. Install UAM and follow the sign-in and approval prompts.</li>
          <li>On your phone, use the same account and workspace. Find UAM under <strong>Plugins → Installed</strong> and try it in a new chat.</li>
        </ol>
        <div><a href="https://chatgpt.com/plugins" class="button">Open ChatGPT Plugins</a></div>
      </section>
      <section class="onboarding-step stack" aria-labelledby="terminal-setup">
        <h2 id="terminal-setup">Set up from a terminal</h2>
        <p>Use one command for Codex and Claude Code. Run it where you use those apps and approve access in the browser.</p>
        ${terminalSetup(endpoint).map(({ id, label, command }) => `<div class="setup-command stack-tight">
          <h3 id="${id}-label">${label}</h3>
          <pre class="setup-code" tabindex="0" role="region" aria-labelledby="${id}-label"><code id="${id}-command">${html(command)}</code></pre>
          <div class="setup-copy">${copyControl(`${id}-command`, `Copy ${label} command`)}</div>
        </div>`).join('')}
      </section>
      <section class="onboarding-step stack-tight" aria-labelledby="connect-claude">
        <h2 id="connect-claude">Claude</h2>
        <p>Add a custom connector, paste the URL, and choose <strong>OAuth</strong> with <strong>Automatic registration</strong>. It also works in Claude mobile and Claude Code signed into the same Claude account.</p>
        <div><a href="https://claude.ai/customize/connectors" class="button">Open Claude Connectors</a></div>
      </section>
      <section class="onboarding-step stack-tight" aria-labelledby="connect-codex">
        <h2 id="connect-codex">Codex</h2>
        <p>In <strong>Settings → MCP servers</strong>, add the URL as <strong>Streamable HTTP</strong> if needed. Select <strong>Authenticate</strong> or run <code>codex mcp login uam</code> to open sign-in.</p>
      </section>
    </div>
    <p class="onboarding-connect-footer">Choose a project and approve access when UAM asks.</p>
  </main><script src="${copyTextPath}" defer></script>`, signOut)
}

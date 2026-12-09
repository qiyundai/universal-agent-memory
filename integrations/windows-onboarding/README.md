# UAM Setup for Windows

Extract `uam-onboarding-windows.zip` into one folder and double-click `Start-UAM.cmd`. The wizard runs as your Windows user. It uses the copy of Windows PowerShell shipped with Windows and applies its script execution setting only to that process.

Open your UAM vault and sign in. Check the assistants you use and select **Set up checked assistants**. Where a CLI is detected, the wizard uses its MCP setup command. ChatGPT and Claude Desktop open their browser setup pages. Open the assistant's sign-in when needed, choose the same vault space for each assistant, and grant read and write access if you want to seed it.

Select an assistant's row to copy its one-time seed prompt or open a fresh chat. **Run seed in Codex** uses the installed CLI when available. A Codex run is marked **Verified** only when its UAM tool trace contains a receipt for the current seed and successfully reads back every reported record revision. A guided chat reports its own result. An approval that requires an interactive session can be completed there using the copied prompt.

The wizard checks native executables and installed desktop packages for the active Windows profile. The supported guided options can also be used from the browser. The wizard saves a seed identifier per vault and assistant for retries in `%LOCALAPPDATA%\UAM\Onboarding`. It reads the Codex trace in memory and keeps only matching receipt and read-back metadata for the current run.

For a self-hosted vault, run `Start-UAM.cmd -VaultOrigin https://vault.example.com` from a terminal. Use the HTTPS origin of the deployment.

Build the ZIP from the repository root with `powershell -NoProfile -File integrations/windows-onboarding/Build-WindowsOnboarding.ps1 -OutputPath dist/uam-onboarding-windows.zip`. Run the logic tests with `powershell -NoProfile -File integrations/windows-onboarding/Test-WindowsOnboarding.ps1`. In a desktop session, pass `-SmokeTest` to `UAM-Onboarding.ps1` for a brief mock UI run.

import { strToU8, zipSync } from 'fflate'
import launcher from '../../integrations/windows-onboarding/Start-UAM.cmd'
import wizard from '../../integrations/windows-onboarding/UAM-Onboarding.ps1'
import wizardCore from '../../integrations/windows-onboarding/Onboarding.Core.ps1'
import seedPrompt from '../../integrations/windows-onboarding/seed-prompt.txt'

export const windowsDownloadPath = '/vault/onboarding/windows.zip'

let packageBytes: ArrayBuffer | undefined

export function windowsDownload() {
  packageBytes ??= Uint8Array.from(zipSync({
    'Start-UAM.cmd': strToU8(launcher),
    'UAM-Onboarding.ps1': strToU8(wizard),
    'Onboarding.Core.ps1': strToU8(wizardCore),
    'seed-prompt.txt': strToU8(seedPrompt),
  })).buffer
  return new Response(packageBytes, {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="uam-onboarding-windows.zip"',
      'Cache-Control': 'max-age=300',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

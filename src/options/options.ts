/** Options page: settings are saved as soon as they change. */
import { sendUiRequest } from '../shared/messages';
import { hasAllSitesAccess, removeAllSitesAccess, requestAllSitesAccess } from '../shared/permissions';
import type { Settings } from '../shared/types';

const saved = document.getElementById('saved')!;
const accessStatus = document.getElementById('access-status')!;
const grant = document.getElementById('grant') as HTMLButtonElement;
const revoke = document.getElementById('revoke') as HTMLButtonElement;
const controls = Array.from(document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-setting]'));

let savedTimer: ReturnType<typeof setTimeout> | undefined;

function announce(text: string): void {
  saved.textContent = text;
  saved.classList.add('is-visible');
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => saved.classList.remove('is-visible'), 1800);
}

function apply(settings: Settings): void {
  for (const control of controls) {
    const key = control.dataset.setting as keyof Settings;
    const value = settings[key];
    if (control instanceof HTMLInputElement && control.type === 'checkbox') control.checked = value === true;
    else control.value = String(value);
  }
}

async function save(control: HTMLInputElement | HTMLSelectElement): Promise<void> {
  const key = control.dataset.setting as keyof Settings;
  const value = control instanceof HTMLInputElement && control.type === 'checkbox' ? control.checked : control.value;
  const reply = await sendUiRequest({ type: 'UPDATE_SETTINGS', patch: { [key]: value } as Partial<Settings> });
  if (reply.ok) {
    apply(reply.data.settings);
    announce('Saved');
  } else {
    announce('Could not save');
  }
}

async function renderAccess(): Promise<void> {
  const allowed = await hasAllSitesAccess();
  accessStatus.textContent = allowed
    ? 'Access to all sites is allowed.'
    : 'Access is limited to the tab you use the extension on.';
  grant.hidden = allowed;
  revoke.hidden = !allowed;
}

grant.addEventListener('click', () => {
  // Called directly from the click so Chrome accepts it as a user gesture.
  void requestAllSitesAccess().then(async (granted) => {
    await sendUiRequest({ type: 'ACCESS_CHANGED' });
    await renderAccess();
    announce(granted ? 'Access allowed' : 'Access not changed');
  });
});

revoke.addEventListener('click', () => {
  void removeAllSitesAccess().then(async () => {
    await sendUiRequest({ type: 'ACCESS_CHANGED' });
    await renderAccess();
    announce('Access removed');
  });
});

for (const control of controls) {
  control.addEventListener('change', () => void save(control));
}

chrome.permissions.onAdded.addListener(() => void renderAccess());
chrome.permissions.onRemoved.addListener(() => void renderAccess());

document.getElementById('version')!.textContent = `Version ${chrome.runtime.getManifest().version}`;

void sendUiRequest({ type: 'GET_SETTINGS' }).then((reply) => {
  if (reply.ok) apply(reply.data.settings);
});
void renderAccess();

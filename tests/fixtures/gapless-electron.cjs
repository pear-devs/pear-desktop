const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');

// A local, silent fixture. Never open the real app profile or a network page.
fs.mkdirSync(process.env.PEAR_GAPLESS_TEST_PROFILE, { recursive: true });
app.setPath('userData', process.env.PEAR_GAPLESS_TEST_PROFILE);
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
let window;
app.whenReady().then(async () => {
  window = new BrowserWindow({ show: false });
  window.webContents.setAudioMuted(true);
  await window.loadURL('data:text/html,<title>Gapless offline tests</title>');
});
app.on('window-all-closed', () => app.quit());

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');

// A local, silent fixture. Never open the real app profile or a network page.
fs.mkdirSync(process.env.PEAR_GAPLESS_TEST_PROFILE, { recursive: true });
app.setPath('userData', process.env.PEAR_GAPLESS_TEST_PROFILE);

// A killed runner cannot call app.close(). Exit even if the renderer is stuck.
const launcherPid = process.ppid;
function checkLauncher() {
  if (launcherPid <= 1 || process.ppid !== launcherPid) {
    app.exit(1);
    return;
  }
  try {
    // Windows can keep reporting the original parent PID after it has exited.
    process.kill(launcherPid, 0);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    app.exit(1);
  }
}
checkLauncher();
setInterval(checkLauncher, 1000).unref();

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
let window;
app.whenReady().then(async () => {
  window = new BrowserWindow({ show: false });
  window.webContents.setAudioMuted(true);
  await window.loadURL('data:text/html,<title>Gapless offline tests</title>');
});
app.on('window-all-closed', () => app.quit());

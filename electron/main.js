const { app, BrowserWindow, protocol, ipcMain, net, dialog } = require("electron");
const path = require("path");
const fs = require('fs');
const dotenv = require('dotenv');

// Development may use a local .env. Packaged builds load an allowlisted,
// non-secret runtime config generated at build time, plus an optional
// machine-local .env inside userData (never bundled into the installer).
if (!app.isPackaged) {
  dotenv.config();
} else {
  const localUserEnv = path.join(app.getPath('userData'), '.env');
  if (fs.existsSync(localUserEnv)) {
    dotenv.config({ path: localUserEnv });
  }
  try {
    const runtimeConfig = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'out', 'runtime-config.json'), 'utf8'));
    for (const key of [
      'ADEEGO_COUCHDB_URL',
      'ADEEGO_API_URL',
      'ADEEGO_PRINTER_IP',
      'ADEEGO_PRINTER_SUBNET',
      'OPENAI_MODEL',
      'OPENAI_OAUTH_PORT',
      'OPENAI_OAUTH_ORIGINATOR',
    ]) {
      if (runtimeConfig[key] && !process.env[key]) process.env[key] = String(runtimeConfig[key]);
    }
  } catch (error) {
    console.warn('No packaged runtime configuration was loaded:', error.message);
  }
}
const { openPouchDB } = require("./pouchSync");
const setupIpcHandlers = require("./ipcHandlers");
const { autoUpdater } = require("electron-updater");
const { execFile } = require('child_process');
const {
  DEFAULT_PRINTER_PORT: PRINTER_PORT,
  discoverPrinterIp,
} = require('./services/printerDiscovery');

let escpos;
function getEscpos() {
  if (!escpos) {
    escpos = require('escpos');
    escpos.Network = require('escpos-network');
  }
  return escpos;
}

let serve;
let pouch;
let mainWindow;
let printer; // Store printer connection

// Allow opting out of GPU acceleration only on problematic legacy graphics drivers
if (process.env.ADEEGO_DISABLE_GPU === '1') {
  app.disableHardwareAcceleration();
}

let device;
let printerDiscoveryPromise = null;

function connectPrinterAtIp(ip, port = PRINTER_PORT) {
  const escposLib = getEscpos();
  device = new escposLib.Network(ip, port);
  const printerOptions = { encoding: "GB18030" };
  printer = new escposLib.Printer(device, printerOptions);
  global.printer = { printer, device };
  console.log(`Printer connected at ${ip}:${port}`);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('printer-status', { connected: true, ip, port });
  }
}

async function findAndConnectPrinter() {
  if (printerDiscoveryPromise) {
    return printerDiscoveryPromise;
  }

  printerDiscoveryPromise = (async () => {
    const discovered = await discoverPrinterIp({ port: PRINTER_PORT, logger: console });
    console.log(`Found printer at ${discovered.ip}:${discovered.port}`);
    connectPrinterAtIp(discovered.ip, discovered.port);
    return discovered;
  })().finally(() => {
    printerDiscoveryPromise = null;
  });

  return printerDiscoveryPromise;
}

global.reconnectPrinter = findAndConnectPrinter;

async function connectPrinterWithRetry(retries = 3, delay = 5000) {
  for (let i = 0; i < retries; i++) {
    try {
      await findAndConnectPrinter();
      return; // Success
    } catch (error) {
      console.error(`Printer connection attempt ${i + 1} failed:`, error.message);
      if (i < retries - 1) {
        console.log(`Retrying in ${delay / 1000} seconds...`);
        await new Promise(res => setTimeout(res, delay));
      } else {
        console.error('All printer connection attempts failed.');
        if (mainWindow) {
          mainWindow.webContents.send('printer-status', { connected: false, error: 'All connection attempts failed' });
        }
      }
    }
  }
}

if (app.isPackaged) {
  (async () => {
    const { default: serveFunc } = await import("electron-serve");
    serve = serveFunc({
      directory: path.join(__dirname, "../out"),
    });

    protocol.registerSchemesAsPrivileged([
      { scheme: "app", privileges: { secure: true, standard: true } },
    ]);
  })();
}

const createWindow = () => {
  mainWindow = new BrowserWindow({
    fullscreen: false,
    frame: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.maximize();

  mainWindow.once("ready-to-show", () => {
    if (!app.isPackaged) {
      mainWindow.webContents.openDevTools();
    }
  });

  if (app.isPackaged) {
    serve(mainWindow)
      .then(() => {
        mainWindow.loadURL("app://-");
      })
      .catch(console.error);
  } else {
    mainWindow.loadURL("http://localhost:3333");
    mainWindow.webContents.on("did-fail-load", () => {
      console.log('Failed to load dev server, retrying in 1 second...');
      setTimeout(() => {
        mainWindow.webContents.reloadIgnoringCache();
      }, 1000);
    });
    checkOnlineStatus();
  }
};

function checkNetworkConnection() {
  return new Promise((resolve) => {
    const request = net.request("https://www.google.com");
    request.on("response", () => {
      resolve(true);
    });
    request.on("error", () => {
      resolve(false);
    });
    request.end();
  });
}

async function checkOnlineStatus() {
  const online = await checkNetworkConnection();
  mainWindow.webContents.send("online-status-changed", online);
}

autoUpdater.on("update-available", (_event, releaseNotes, releaseName) => {
  const dialogOpts = {
     type: 'info',
     buttons: ['Ok'],
     title: 'Update Available',
     message: process.platform === 'win32' ? releaseNotes : releaseName,
     detail: 'A new version download started. The app will be restarted to install the update.'
  };
  dialog.showMessageBox(dialogOpts);
});

autoUpdater.on("update-downloaded", async (_event, releaseNotes, releaseName) => {
  const dialogOpts = {
    type: 'info',
    buttons: ['Restart', 'Later'],
    title: 'Application Update',
    message: process.platform === 'win32' ? releaseNotes : releaseName,
    detail: 'A new version has been downloaded. Restart the application to apply the updates.'
  };
  try {
    const returnValue = await dialog.showMessageBox(dialogOpts);
    if (returnValue.response === 0) {
      // Prepare for update
      prepareForUpdate();
    }
  } catch (error) {
    autoUpdater.logger.error('Error showing update dialog:', error);
  }
});

autoUpdater.logger = require('electron-log');
autoUpdater.logger.transports.file.level = 'debug';

// Ensure proper permissions for auto-updater without blocking window creation
function ensureAutoUpdaterPermissions() {
  const appUpdateDir = path.join(app.getPath('userData'), 'update');
  const markerPath = path.join(appUpdateDir, '.acl-ready');
  try {
    if (!fs.existsSync(appUpdateDir)) {
      fs.mkdirSync(appUpdateDir, { recursive: true });
    }
    fs.accessSync(appUpdateDir, fs.constants.W_OK);

    // Grant full control to Users group on Windows once, asynchronously
    if (process.platform === 'win32' && !fs.existsSync(markerPath)) {
      execFile('icacls', [appUpdateDir, '/grant', 'Users:F', '/T'], { windowsHide: true }, (err) => {
        if (err) {
          autoUpdater.logger.error('Error ensuring auto-updater permissions:', err);
          return;
        }
        fs.writeFile(markerPath, 'ok\n', () => {});
      });
    }
  } catch (err) {
    autoUpdater.logger.error('Error ensuring auto-updater permissions:', err);
    dialog.showErrorBox('Update Error', 'Unable to access the update directory. Please run the application as an administrator.');
  }
}

function prepareForUpdate() {
  // Close all windows
  BrowserWindow.getAllWindows().forEach(window => {
    window.close();
  });

  // Close PouchDB
  if (pouch && !pouch.isClosed) {
    console.log("Closing PouchDB...");
    pouch.close();
  }

  // Close printer connection
  if (printer) {
    try {
      device.close();
      console.log("Printer connection closed");
    } catch (error) {
      console.error("Error closing printer connection:", error);
    }
  }

  // Set a flag to prevent the app from restarting
  app.isQuitting = true;

  // Wait a bit to ensure everything is closed, then quit and install
  setTimeout(() => {
    app.quit();
    autoUpdater.quitAndInstall(false, true);
  }, 2000);
}

app.on("ready", async () => {
  try {
    pouch = openPouchDB();
    console.log("PouchDB opened successfully");

    createWindow();
    setupIpcHandlers(ipcMain, pouch, mainWindow);
    ensureAutoUpdaterPermissions();

    // Connect to printer in the background so Windows startup is never blocked
    connectPrinterWithRetry().catch((err) => {
      console.error('Background printer discovery failed:', err?.message || err);
    });

    checkOnlineStatus();
    setInterval(checkOnlineStatus, 60000);

    require("electron").powerMonitor.on("suspend", checkOnlineStatus);
    require("electron").powerMonitor.on("resume", checkOnlineStatus);

    // Check for updates on app start
    if (app.isPackaged) {
      autoUpdater.checkForUpdates();
    }
  } catch (error) {
    console.error("Failed to open PouchDB:", error);
    app.quit();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && !app.isQuitting) {
    app.quit();
  }
});

app.on("before-quit", async (event) => {
  if (!app.isQuitting) {
    event.preventDefault();

    // Close printer connection
    if (printer) {
      try {
        device.close();
        console.log("Printer connection closed");
      } catch (error) {
        console.error("Error closing printer connection:", error);
      }
    }

    if (pouch && !pouch.isClosed) {
      console.log("Closing PouchDB...");
      pouch.close();
    }

    console.log("PouchDB closed. Quitting app...");
    app.exit(0);
  }
});

const { app, BrowserWindow, protocol, ipcMain, net, dialog } = require("electron");
const path = require("path");
const fs = require('fs');
const os = require('os');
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
const nodeNet = require('net');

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
const PRINTER_PORT = 9100;
const PRINTER_SCAN_CONCURRENCY = 32;
const PRINTER_SCAN_TIMEOUT_MS = 500;

function detectLocalPrinterSubnet() {
  const configuredSubnet = String(process.env.ADEEGO_PRINTER_SUBNET || '').trim();
  if (configuredSubnet) return configuredSubnet;

  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal && entry.address) {
        const octets = entry.address.split('.');
        if (octets.length === 4) {
          return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
        }
      }
    }
  }
  return '192.168.8.0/24';
}

function parseSubnetHosts(target) {
  const trimmed = String(target || '').trim();
  if (!trimmed) return [];

  const cidrMatch = trimmed.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/);
  if (cidrMatch) {
    const prefix = `${cidrMatch[1]}.${cidrMatch[2]}.${cidrMatch[3]}`;
    const mask = Number(cidrMatch[5]);
    if (mask >= 24 && mask <= 32) {
      const hostCount = Math.max(1, (1 << (32 - mask)) - 2);
      const baseLastOctet = Number(cidrMatch[4]) & (~((1 << (32 - mask)) - 1) & 255);
      const start = mask === 32 ? Number(cidrMatch[4]) : baseLastOctet + 1;
      const end = mask === 32 ? Number(cidrMatch[4]) : Math.min(254, baseLastOctet + hostCount);
      const hosts = [];
      for (let octet = start; octet <= end; octet += 1) {
        hosts.push(`${prefix}.${octet}`);
      }
      return hosts;
    }
  }

  const rangeMatch = trimmed.match(/^(\d{1,3}\.\d{1,3}\.\d{1,3})\.(\d{1,3})-(\d{1,3})$/);
  if (rangeMatch) {
    const start = Math.max(1, Math.min(254, Number(rangeMatch[2])));
    const end = Math.max(start, Math.min(254, Number(rangeMatch[3])));
    const hosts = [];
    for (let octet = start; octet <= end; octet += 1) {
      hosts.push(`${rangeMatch[1]}.${octet}`);
    }
    return hosts;
  }

  if (nodeNet.isIPv4(trimmed)) {
    return [trimmed];
  }

  return [];
}

function probeTcpPort(ip, port, timeoutMs = PRINTER_SCAN_TIMEOUT_MS, activeSockets = null) {
  return new Promise((resolve) => {
    const socket = new nodeNet.Socket();
    let settled = false;

    const finish = (isOpen) => {
      if (settled) return;
      settled = true;
      if (activeSockets) activeSockets.delete(socket);
      socket.destroy();
      resolve(isOpen);
    };

    if (activeSockets) activeSockets.add(socket);
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, ip);
  });
}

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
  const configuredIp = String(process.env.ADEEGO_PRINTER_IP || '').trim();
  if (configuredIp) {
    connectPrinterAtIp(configuredIp, PRINTER_PORT);
    return;
  }

  const targetSubnet = detectLocalPrinterSubnet();
  const hosts = parseSubnetHosts(targetSubnet);
  if (hosts.length === 0) {
    throw new Error(`Invalid printer subnet target: ${targetSubnet}`);
  }

  console.log(`Scanning for network printer on ${targetSubnet}...`);
  let nextIndex = 0;
  let foundIp = null;
  const activeSockets = new Set();

  const abortRemaining = () => {
    for (const socket of activeSockets) {
      socket.destroy();
    }
    activeSockets.clear();
  };

  const worker = async () => {
    while (!foundIp && nextIndex < hosts.length) {
      const ip = hosts[nextIndex];
      nextIndex += 1;
      const isOpen = await probeTcpPort(ip, PRINTER_PORT, PRINTER_SCAN_TIMEOUT_MS, activeSockets);
      if (isOpen && !foundIp) {
        foundIp = ip;
        abortRemaining();
        return;
      }
    }
  };

  const workerCount = Math.min(PRINTER_SCAN_CONCURRENCY, hosts.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (!foundIp) {
    throw new Error(`No open printer port found on ${targetSubnet}.`);
  }

  console.log(`Found printer at ${foundIp}:${PRINTER_PORT}`);
  connectPrinterAtIp(foundIp, PRINTER_PORT);
}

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

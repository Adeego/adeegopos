const os = require('os');
const nodeNet = require('net');

const DEFAULT_PRINTER_PORT = 9100;
const DEFAULT_SCAN_CONCURRENCY = 32;
const DEFAULT_SCAN_TIMEOUT_MS = 800;
const FALLBACK_SUBNET = '192.168.8.0/24';
const VIRTUAL_INTERFACE_PATTERN = /(vethernet|wsl|docker|vbox|virtualbox|vmware|hyper-v|tailscale|zerotier|hamachi|wireguard|tun|tap|utun|br-|virbr|loopback)/i;

function isLinkLocalIpv4(ip) {
  return /^169\.254\./.test(String(ip || ''));
}

function getPrivateSubnetPriority(ip, interfaceName = '') {
  const isVirtual = VIRTUAL_INTERFACE_PATTERN.test(String(interfaceName || ''));
  const octets = String(ip || '').split('.').map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return 99;
  }

  let base = 4;
  if (octets[0] === 192 && octets[1] === 168) {
    base = 0;
  } else if (octets[0] === 10) {
    base = 1;
  } else if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) {
    base = 2;
  } else if (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) {
    base = 5; // CGNAT / Tailscale
  }

  return isVirtual ? base + 10 : base;
}

function detectLocalPrinterSubnets({
  configuredSubnet = process.env.ADEEGO_PRINTER_SUBNET,
  interfaces = os.networkInterfaces(),
} = {}) {
  const ordered = [];
  const seen = new Set();

  const pushUnique = (subnet) => {
    const trimmed = String(subnet || '').trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ordered.push(trimmed);
  };

  const configuredList = String(configuredSubnet || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const subnet of configuredList) {
    pushUnique(subnet);
  }

  const candidates = [];
  for (const [interfaceName, entries] of Object.entries(interfaces || {})) {
    for (const entry of entries || []) {
      const isIpv4 = entry && (entry.family === 'IPv4' || entry.family === 4);
      if (!isIpv4 || entry.internal || !entry.address || isLinkLocalIpv4(entry.address)) {
        continue;
      }
      const octets = String(entry.address).split('.');
      if (octets.length !== 4) continue;
      const subnet = `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
      candidates.push({
        subnet,
        priority: getPrivateSubnetPriority(entry.address, interfaceName),
      });
    }
  }

  candidates
    .sort((a, b) => a.priority - b.priority)
    .forEach((candidate) => pushUnique(candidate.subnet));

  pushUnique(FALLBACK_SUBNET);
  return ordered;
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

function probeTcpPort(ip, port = DEFAULT_PRINTER_PORT, timeoutMs = DEFAULT_SCAN_TIMEOUT_MS, activeSockets = null) {
  return new Promise((resolve) => {
    const socket = new nodeNet.Socket();
    let settled = false;

    const finish = (isOpen) => {
      if (settled) return;
      settled = true;
      if (activeSockets) activeSockets.delete(socket);
      socket.removeAllListeners();
      socket.destroy();
      resolve(isOpen);
    };

    if (activeSockets) activeSockets.add(socket);
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
    socket.connect(port, ip);
  });
}

async function scanHostsForOpenPort(hosts, {
  port = DEFAULT_PRINTER_PORT,
  timeoutMs = DEFAULT_SCAN_TIMEOUT_MS,
  concurrency = DEFAULT_SCAN_CONCURRENCY,
  probe = probeTcpPort,
} = {}) {
  if (!Array.isArray(hosts) || hosts.length === 0) {
    return null;
  }

  let nextIndex = 0;
  let foundIp = null;
  const activeSockets = new Set();

  const abortRemaining = () => {
    for (const socket of Array.from(activeSockets)) {
      socket.destroy();
    }
    activeSockets.clear();
  };

  const worker = async () => {
    while (!foundIp && nextIndex < hosts.length) {
      const ip = hosts[nextIndex];
      nextIndex += 1;
      const isOpen = await probe(ip, port, timeoutMs, activeSockets);
      if (isOpen && !foundIp) {
        foundIp = ip;
        abortRemaining();
        return;
      }
    }
  };

  const workerCount = Math.min(Math.max(1, concurrency), hosts.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  abortRemaining();
  return foundIp;
}

async function discoverPrinterIp({
  configuredIp = process.env.ADEEGO_PRINTER_IP,
  configuredSubnet = process.env.ADEEGO_PRINTER_SUBNET,
  interfaces = os.networkInterfaces(),
  port = DEFAULT_PRINTER_PORT,
  timeoutMs = DEFAULT_SCAN_TIMEOUT_MS,
  concurrency = DEFAULT_SCAN_CONCURRENCY,
  probe = probeTcpPort,
  logger = console,
} = {}) {
  const explicitIp = String(configuredIp || '').trim();
  if (explicitIp) {
    return { ip: explicitIp, port, subnet: null };
  }

  const subnets = detectLocalPrinterSubnets({ configuredSubnet, interfaces });
  for (const subnet of subnets) {
    const hosts = parseSubnetHosts(subnet);
    if (hosts.length === 0) continue;

    logger?.log?.(`Scanning for network printer on ${subnet}...`);
    const foundIp = await scanHostsForOpenPort(hosts, { port, timeoutMs, concurrency, probe });
    if (foundIp) {
      return { ip: foundIp, port, subnet };
    }
  }

  throw new Error(`No open printer port found on ${subnets.join(', ')}.`);
}

module.exports = {
  DEFAULT_PRINTER_PORT,
  DEFAULT_SCAN_CONCURRENCY,
  DEFAULT_SCAN_TIMEOUT_MS,
  FALLBACK_SUBNET,
  detectLocalPrinterSubnets,
  discoverPrinterIp,
  parseSubnetHosts,
  probeTcpPort,
  scanHostsForOpenPort,
};

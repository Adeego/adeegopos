const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

const {
  detectLocalPrinterSubnets,
  discoverPrinterIp,
  parseSubnetHosts,
  probeTcpPort,
  scanHostsForOpenPort,
} = require('../electron/services/printerDiscovery');
const { printReceipt, renderSale } = require('../electron/services/printerService');

test('detectLocalPrinterSubnets prioritizes physical LAN subnets over virtual and link-local adapters', () => {
  const subnets = detectLocalPrinterSubnets({
    configuredSubnet: '',
    interfaces: {
      'vEthernet (WSL)': [{ family: 'IPv4', internal: false, address: '172.24.16.1' }],
      'Tailscale': [{ family: 'IPv4', internal: false, address: '100.88.12.5' }],
      'Ethernet (APIPA)': [{ family: 'IPv4', internal: false, address: '169.254.10.2' }],
      'Wi-Fi': [{ family: 'IPv4', internal: false, address: '192.168.1.42' }],
      'Loopback': [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    },
  });

  assert.equal(subnets[0], '192.168.1.0/24');
  assert.equal(subnets.includes('169.254.10.0/24'), false);
  assert.equal(subnets.includes('192.168.8.0/24'), true);
});

test('detectLocalPrinterSubnets honors ADEEGO_PRINTER_SUBNET first', () => {
  const subnets = detectLocalPrinterSubnets({
    configuredSubnet: '192.168.50.0/24',
    interfaces: {
      'Wi-Fi': [{ family: 'IPv4', internal: false, address: '192.168.1.42' }],
    },
  });

  assert.equal(subnets[0], '192.168.50.0/24');
  assert.equal(subnets[1], '192.168.1.0/24');
});

test('scanHostsForOpenPort settles immediately when aborting remaining in-flight sockets', async () => {
  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // Include unreachable/blackhole IPs alongside 127.0.0.1 so multiple workers have
    // active sockets when 127.0.0.1 connects and abortRemaining() destroys them.
    const hosts = [
      '10.255.255.1',
      '10.255.255.2',
      '10.255.255.3',
      '127.0.0.1',
      '10.255.255.4',
      '10.255.255.5',
    ];

    const startedAt = Date.now();
    const foundIp = await Promise.race([
      scanHostsForOpenPort(hosts, { port, timeoutMs: 2500, concurrency: 6, probe: probeTcpPort }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Scanner hung after abortRemaining')), 2000)),
    ]);

    assert.equal(foundIp, '127.0.0.1');
    assert.ok(Date.now() - startedAt < 1500, 'Scanner should settle promptly once printer is found');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('discoverPrinterIp falls back across subnets and returns configured IP directly', async () => {
  const direct = await discoverPrinterIp({ configuredIp: '192.168.8.120', port: 9100 });
  assert.deepEqual(direct, { ip: '192.168.8.120', port: 9100, subnet: null });

  const probedSubnets = [];
  const discovered = await discoverPrinterIp({
    configuredIp: '',
    configuredSubnet: '192.168.10.1-2,192.168.20.1-2',
    interfaces: {},
    port: 9100,
    concurrency: 2,
    logger: { log() {} },
    probe: async (ip) => {
      probedSubnets.push(ip);
      return ip === '192.168.20.2';
    },
  });

  assert.equal(discovered.ip, '192.168.20.2');
  assert.equal(discovered.subnet, '192.168.20.1-2');
  assert.ok(probedSubnets.includes('192.168.10.1'));
  assert.deepEqual(parseSubnetHosts('192.168.20.1-2'), ['192.168.20.1', '192.168.20.2']);
});

test('renderSale prints customer address when present and omits it when blank', () => {
  const makeRecorder = () => {
    const lines = [];
    const printer = {
      font() { return this; },
      align() { return this; },
      style() { return this; },
      size() { return this; },
      cut() { return this; },
      tableCustom(cols) { lines.push(cols.map((c) => c.text).join(' | ')); return this; },
      text(value) { lines.push(value); return this; },
    };
    return { printer, lines };
  };

  const baseSale = {
    _id: 'S1:sale:1',
    createdAt: '2026-12-19T08:00:00.000Z',
    paymentMethod: 'CASH',
    servedBy: 'Amina',
    totalAmount: 250,
    totalItems: 1,
    transactionCost: 0,
    items: [{ name: 'Milk 1L', quantity: 1, subtotal: 250 }],
  };

  const withAddress = makeRecorder();
  renderSale(withAddress.printer, { ...baseSale, address: 'Ali Hassan\nSouth B Estate, House 14' });
  assert.ok(withAddress.lines.includes('Address: Ali Hassan'));
  assert.ok(withAddress.lines.includes('South B Estate, House 14'));

  const withoutAddress = makeRecorder();
  renderSale(withoutAddress.printer, { ...baseSale, address: '' });
  assert.equal(withoutAddress.lines.some((line) => String(line).startsWith('Address:')), false);
});

test('printReceipt flushes data to TCP printer before closing and supports on-demand reconnect', async () => {
  const receivedChunks = [];
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => receivedChunks.push(chunk));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const previousPrinter = global.printer;
  const previousReconnect = global.reconnectPrinter;
  let reconnectCalls = 0;

  try {
    global.printer = null;
    global.reconnectPrinter = async () => {
      reconnectCalls += 1;
      global.printer = {
        printer: {},
        device: { address: '127.0.0.1', port },
      };
    };

    const result = await printReceipt({
      _id: 'S1:sale:print-1',
      createdAt: '2026-12-19T08:00:00.000Z',
      paymentMethod: 'CASH',
      servedBy: 'Cashier',
      address: 'Walk-in Guest, South B',
      totalAmount: 100,
      totalItems: 1,
      transactionCost: 0,
      items: [{ name: 'Bread', quantity: 1, subtotal: 100 }],
    });

    assert.equal(result.success, true, result.error);
    assert.equal(reconnectCalls, 1);

    // Give the loopback server socket a brief tick to receive flushed bytes
    await new Promise((resolve) => setTimeout(resolve, 50));
    const printedText = Buffer.concat(receivedChunks).toString('utf8');
    assert.ok(printedText.includes('ADEEGO MART'));
    assert.ok(printedText.includes('Address: Walk-in Guest, South B'));
    assert.ok(printedText.includes('1 x Bread'));
  } finally {
    global.printer = previousPrinter;
    global.reconnectPrinter = previousReconnect;
    await new Promise((resolve) => server.close(resolve));
  }
});

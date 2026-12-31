import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Stands in for the program that runs the workspaces, microsandbox 0.8.7. It says and does what that one was measured to
 * say and do, but its machines are only processes that wait, and a command in one runs on this computer. `faults.json`
 * in its folder says how it goes wrong: which command, what happens, and how often.
 *
 *   hang      it never ends             nothing   it ends well and has done nothing
 *   half      it stops in the middle    other     what it makes is not what was asked for
 *   refuse    it says no                silent    its answer is not whole
 *   deaf      a machine does not listen when it is to stop, and with `very` it cannot be ended by the program either
 */

const [program, ...args] = process.argv.slice(2);
const home = process.env.MSB_HOME;
const at = (...names) => path.join(home, ...names);
const say = (text) => fs.writeSync(1, `${text}\n`);
const fail = (text, code = 1) => {
  fs.writeSync(2, `error: ${text}\n`);
  process.exit(code);
};
const read = (file, otherwise) => {
  try {
    return JSON.parse(fs.readFileSync(at(file), 'utf8'));
  } catch {
    return otherwise;
  }
};
const write = (file, what) => {
  fs.writeFileSync(at(`${file}.${process.pid}`), JSON.stringify(what));
  fs.renameSync(at(`${file}.${process.pid}`), at(file));
};

if (args[0] === 'machine') {
  // One that is on: a process with its name in its command, like the real one.
  process.title = [program, ...args].join(' ');
  if (args.includes('--deaf')) for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(signal, () => {});
  setInterval(() => {}, 60_000);
  await new Promise(() => {});
}

fs.mkdirSync(home, { recursive: true });
fs.appendFileSync(at('calls.jsonl'), `${JSON.stringify({ args, env: process.env, cwd: process.cwd(), umask: process.umask() })}\n`);

const faults = read('faults.json', {});
const command = args[0] === 'image' ? 'image' : args[0];
/** Says whether this fault happens now, and counts it. */
const has = (what) => {
  const fault = faults[command]?.[what];
  if (!fault) return false;
  if (typeof fault === 'number') {
    faults[command][what] = fault - 1;
    write('faults.json', faults);
  }
  return true;
};
if (has('hang')) {
  process.on('SIGTERM', () => {});
  await sleep(600_000);
}
if (has('refuse')) fail('the runtime is not available');

const DIGEST = { x64: 'sha256:6d0f2491e51b4048eed896495be5b492622e469ccfd8f232ca01304ad639c40c', arm64: 'sha256:e4f49ad0dd127a272ed5999706cfe7ce502759c27bae6eb4d9e18e748368ea21' }[process.arch];
const machines = read('machines.json', {});
const keep = () => write('machines.json', machines);
const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    // One that has ended and waits for its parent does nothing any more.
    return process.platform !== 'linux' || !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch {
    return false;
  }
};
for (const one of Object.values(machines)) if (one.status === 'Running' && !isAlive(one.pid)) one.status = one.wasAsked ? 'Stopped' : 'Crashed';
const known = (name) => machines[name] ?? fail(`sandbox not found: ${name}`);
const logs = (name) => at('sandboxes', name, 'logs');

function start(name) {
  const one = machines[name];
  fs.mkdirSync(logs(name), { recursive: true });
  fs.appendFileSync(path.join(logs(name), 'runtime.log'), 'started\n');
  const deaf = faults.stop?.deaf ? ['--deaf'] : [];
  const child = spawn(process.execPath, [process.argv[1], program, 'machine', '--name', name, '--vcpus', String(one.config.resources.cpus), ...deaf], {
    detached: true, stdio: 'ignore',
  });
  child.unref();
  Object.assign(one, { status: 'Running', pid: child.pid, wasAsked: false, startedAt: Date.now() });
  keep();
}
const end = (one, signal) => {
  one.wasAsked = true;
  keep();
  try {
    process.kill(one.pid, signal);
  } catch {
    // It is gone.
  }
};
const isOver = async (one, ms) => {
  for (const until = Date.now() + ms; Date.now() < until; await sleep(10)) if (!isAlive(one.pid)) return true;
  return !isAlive(one.pid);
};

/** The words after a command. What the real program does not know, or what no test expects, ends it. */
function flags(rest, withValue, alone = []) {
  const found = { all: {}, rest: [] };
  while (rest.length > 0) {
    const word = rest.shift();
    if (word === '--') return { ...found, command: rest };
    if (withValue.includes(word)) (found.all[word] ??= []).push(rest.shift());
    else if (alone.includes(word)) found.all[word] = true;
    else if (word.startsWith('-')) fail(`unexpected argument '${word}' found`, 2);
    else found.rest.push(word);
  }
  return found;
}

const minutes = (text) => Number.parseInt(text, 10) * { s: 1, m: 60, h: 3600 }[text.at(-1)];
function rule(text) {
  const [, action, to, protocol, port] = /^(allow|deny)@(\[[^\]]+\]|[^:]+)(?::(\w+):(\d+))?$/.exec(text) ?? fail(`invalid rule: ${text}`, 2);
  if (to === 'dns') return { action, destination: { group: 'host' }, direction: 'egress', ports: [{ start: 53, end: 53 }], protocols: ['udp', 'tcp'] };
  const place = to.replace(/[[\]]/g, '');
  return {
    action, direction: 'egress',
    destination: place.includes('/') ? { cidr: place } : place === 'any' ? 'any' : { group: place },
    ports: port ? [{ start: Number(port), end: Number(port) }] : [], protocols: protocol ? [protocol] : [],
  };
}

/** What the real one shows after `create` with these flags, measured on 31 December 2026. */
function configOf(image, name, given) {
  const one = (flag) => given[flag]?.[0] ?? fail(`${flag} is missing`, 2);
  const cpus = Number(one('--cpus'));
  const memory = /^(\d+)M$/.exec(one('--memory'))?.[1] ?? fail('invalid memory', 2);
  const disk = /^(\d+)G$/.exec(one('--root-disk'))?.[1] ?? fail('invalid disk', 2);
  return {
    name, env: given['-e'],
    image: { Oci: { reference: image, root_disk: { kind: 'managed', size_mib: disk * 1024 } } },
    manifest_digest: DIGEST,
    resources: { cpus, max_cpus: cpus, max_memory_mib: Number(memory), memory_mib: Number(memory) },
    lifecycle: { ephemeral: false, idle_timeout_secs: minutes(one('--idle-timeout')), max_duration_secs: minutes(one('--max-duration')) },
    deployment_profile: one('--deployment-profile').replace('-', '_'),
    security_profile: 'default',
    network: {
      dns: { nameservers: [], query_timeout_ms: 5000, rebind_protection: true },
      enabled: true, strict: true, interface: {}, max_connections: Number(one('--max-tcp-connections')),
      policy: {
        default_egress: 'deny', default_ingress: 'allow',
        rules: [...one('--net-rule').split(',').map(rule), ...(one('--net') === 'public' ? ['allow@dns', 'allow@public'].map(rule) : [])],
      },
      ports: [], secrets: { secrets: [], violation_action: 'block-and-log' },
      tls: { enabled: false, intercepted_ports: [443], verify_upstream: true }, trust_host_cas: false,
    },
    mounts: [], patches: [],
  };
}

const commands = {
  '--version': () => say(has('other') ? 'msb 0.8.8' : 'msb 0.8.7'),

  async pull([image]) {
    const images = read('images.json', {});
    if (images[image]) return say(`  ✓ Pulled              ${image} (already cached)`);
    if (faults.pull?.only && !image.startsWith(faults.pull.only)) fail(`registry error: toomanyrequests: Data limit exceeded`);
    if (has('nothing')) return say(`  ✓ Pulled              ${image}`);
    fs.mkdirSync(at('cache', 'tmp'), { recursive: true });
    for (const layer of ['a', 'b']) {
      const part = at('cache', 'tmp', `sha256_${layer}.part`);
      for (let i = 0; i < 3; i += 1) {
        fs.appendFileSync(part, Buffer.alloc(1_000_000));
        await sleep(faults.pull?.slowly ?? 5);
      }
      if (has('half')) fail('the connection was closed');
      fs.rmSync(part);
    }
    write('images.json', { ...images, [image]: { digest: DIGEST } });
    say(`  ✓ Pulled              ${image}`);
  },

  image(rest) {
    const [what, name] = flags(rest, ['--format']).rest;
    if (what !== 'inspect') fail('unknown command', 2);
    const image = read('images.json', {})[name] ?? fail(`image not found: ${name}`);
    say(JSON.stringify(has('other') ? { digest: 'sha256:0' } : image));
  },

  ls(rest) {
    flags(rest, ['--format']);
    const list = JSON.stringify(Object.entries(machines).map(([name, { status }]) => ({ name, status, image: 'node', created_at: '2026-12-31T00:00:00Z' })));
    say(has('silent') ? list.slice(0, -3) : list);
  },

  create(rest) {
    const { rest: [image], all } = flags(rest, [
      '--name', '--pull', '--cpus', '--memory', '--root-disk', '--deployment-profile', '--idle-timeout', '--max-duration', '--max-tcp-connections', '--net', '--net-rule', '-e',
    ]);
    const [name] = all['--name'];
    if (!read('images.json', {})[image]) fail(`image not found: ${image}`);
    if (machines[name]) fail(`sandbox already exists: ${name}`);
    if (has('nothing')) return;
    const config = configOf(image, name, all);
    if (has('other')) config.network.policy.rules.splice(2, 1);
    machines[name] = { config, sent: 0 };
    fs.mkdirSync(logs(name), { recursive: true });
    fs.mkdirSync(at('sandboxes', name, 'root'), { recursive: true });
    start(name);
    if (has('half')) fail('the runtime did not become ready');
  },

  inspect(rest) {
    const { config } = known(flags(rest, ['--format']).rest[0]);
    const text = JSON.stringify({ config, active_config: null });
    say(has('silent') ? text.slice(0, 200) : text);
  },

  start(rest) {
    const [name] = rest;
    if (known(name).status === 'Running') fail(`sandbox already running: ${name}`);
    if (has('nothing')) return;
    start(name);
  },

  async stop(rest) {
    const { rest: [name], all } = flags(rest, ['-t'], ['--force']);
    const one = known(name);
    if (one.status !== 'Running') return;
    if (has('nothing')) return;
    if (all['--force'] && faults.stop?.deaf === 'very') fail('the runtime did not release the sandbox');
    end(one, all['--force'] ? 'SIGKILL' : 'SIGTERM');
    if (await isOver(one, Number(all['-t']?.[0] ?? 10) * 1000)) return;
    fail(`sandbox '${name}' did not reach completion and runtime release; the shutdown request may still complete; no kill was requested`);
  },

  rm([name]) {
    if (known(name).status === 'Running') fail(`sandbox still running: cannot remove sandbox '${name}': still running`);
    if (has('nothing')) return;
    // First what is on the disk. When that fails, it still knows the machine.
    fs.rmSync(at('sandboxes', name), { recursive: true, force: true });
    delete machines[name];
    keep();
  },

  async exec(rest) {
    const { rest: [name], command: [file, ...words] } = flags(rest, [], ['--stream', '--no-stdin']);
    const one = known(name);
    // As measured: a command wakes one that is off, and lets it go off again afterwards.
    const wasOff = one.status !== 'Running';
    if (wasOff) start(name);
    const log = path.join(logs(name), 'exec.log');
    const note = (text) => {
      try {
        fs.appendFileSync(log, text);
      } catch {
        // Capture disabled.
      }
    };
    // A wall around this computer, for the program that tries it: only the internet answers.
    if (faults.wall === 'closed' && words[2]?.startsWith('{"ways"')) {
      say(JSON.stringify(JSON.parse(words[2]).ways.map((way) => (way.say === 'https' ? 'answer' : 'silence'))));
      return;
    }
    const env = { PATH: process.env.PATH, ...Object.fromEntries((one.config.env ?? []).map((pair) => pair.split('='))) };
    const child = spawn(file.endsWith('/node') ? process.execPath : file, words, { cwd: at('sandboxes', name, 'root'), env, stdio: [args.includes('--no-stdin') ? 'ignore' : 'inherit', 'pipe', 'inherit'] });
    child.stdout.on('data', (part) => (note(part), fs.writeSync(1, part)));
    // The line goes when the machine goes.
    const watching = setInterval(() => {
      if (isAlive(one.pid)) return;
      child.kill('SIGKILL');
      process.exit(137);
    }, 20);
    const code = await new Promise((resolve) => child.once('close', resolve));
    clearInterval(watching);
    if (wasOff) end(machines[name], 'SIGKILL');
    process.exit(code ?? 1);
  },

  metrics(rest) {
    const [name] = flags(rest, ['--format']).rest;
    if (known(name).status !== 'Running') fail(`sandbox is not running: ${name}`);
    say(JSON.stringify({ name, net_tx_bytes: read('sent.json', {})[name] ?? 0, net_rx_bytes: 0, memory_bytes: 1 }));
  },
};

const run = commands[args[0]] ?? fail(`unrecognized subcommand '${args[0]}'`, 2);
await run(args.slice(1));
process.exit(0);

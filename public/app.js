const form = document.querySelector('#job-form');
const modeButtons = [...document.querySelectorAll('.mode button')];
const mavenRunnerButtons = [...document.querySelectorAll('[data-maven-runner]')];
const phaseLabel = document.querySelector('#phaseLabel');
const countLabel = document.querySelector('#countLabel');
const bytesLabel = document.querySelector('#bytesLabel');
const statusLabel = document.querySelector('#statusLabel');
const bar = document.querySelector('#bar');
const byteBar = document.querySelector('#byteBar');
const events = document.querySelector('#events');

let currentMode = 'stage';
let currentMavenRunner = 'system';
let stream = null;
let streamFinished = false;

function value(id) {
  return document.querySelector(`#${id}`).value.trim();
}

function setMode(mode) {
  currentMode = mode;
  const publishInputType = value('publishInputType') || 'staging';
  modeButtons.forEach((button) => button.classList.toggle('active', button.dataset.mode === mode));
  document.querySelectorAll('.stage-only').forEach((el) => { el.style.display = mode === 'stage' ? 'block' : 'none'; });
  document.querySelectorAll('.publish-only').forEach((el) => { el.style.display = mode === 'publish' ? 'block' : 'none'; });
  document.querySelectorAll('.publish-bundle-only').forEach((el) => {
    el.style.display = mode === 'publish' && publishInputType === 'bundle' ? 'block' : 'none';
  });
  document.querySelectorAll('.pack-only').forEach((el) => { el.style.display = mode === 'pack' ? 'block' : 'none'; });
  document.querySelectorAll('.common-staging').forEach((el) => {
    const needsStaging = ['verify', 'pack'].includes(mode) || (mode === 'publish' && publishInputType === 'staging');
    el.style.display = needsStaging ? 'block' : 'none';
  });
  document.querySelectorAll('.maven-only').forEach((el) => {
    el.style.display = mode === 'stage' && value('ecosystem') === 'maven' ? 'block' : 'none';
  });
}

function cliArgs() {
  if (currentMode === 'stage') {
    const args = ['--ecosystem', value('ecosystem'), '--project', value('project') || processPlaceholder()];
    if (value('out')) args.push('--out', value('out'));
    if (value('ecosystem') === 'maven' && value('phase')) args.push('--phase', value('phase'));
    if (value('ecosystem') === 'maven' && value('goals')) args.push('--goals', value('goals'));
    if (value('ecosystem') === 'maven' && currentMavenRunner === 'wrapper') args.push('--maven-command', './mvnw');
    if (value('ecosystem') === 'maven' && currentMavenRunner === 'system') args.push('--maven-command', 'mvn');
    if (value('ecosystem') === 'maven' && document.querySelector('#skipBuild').checked) args.push('--skip-build');
    return args;
  }
  if (currentMode === 'publish') {
    const args = ['--nexus-url', value('nexusUrl'), '--repo', value('repo'), '--continue-on-error'];
    if (value('publishInputType') === 'bundle') {
      args.push('--bundle', value('bundle'));
      if (value('extractDir')) args.push('--extract-dir', value('extractDir'));
    } else {
      args.push('--staging', value('staging'));
    }
    return args;
  }
  if (currentMode === 'pack') {
    const args = ['--staging', value('staging')];
    if (value('bundleOut')) args.push('--out', value('bundleOut'));
    return args;
  }
  return ['--staging', value('staging')];
}

function processPlaceholder() {
  return '.';
}

function formatBytes(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = Number(bytes || 0);
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const digits = unitIndex === 0 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unitIndex]}`;
}

function addEvent(event) {
  phaseLabel.textContent = event.phase || 'unknown';
  statusLabel.textContent = event.status || '';
  const totalBytes = event.totalBytes || 0;
  const currentBytes = event.currentBytes || 0;
  const total = event.total || 0;
  const current = event.current || 0;
  countLabel.textContent = total ? `${current}/${total}` : '0/0';
  bar.style.width = total ? `${Math.min(100, Math.round((current / total) * 100))}%` : '0%';
  bytesLabel.textContent = totalBytes ? `${formatBytes(currentBytes)} / ${formatBytes(totalBytes)}` : '-';
  byteBar.style.width = totalBytes ? `${Math.min(100, Math.round((currentBytes / totalBytes) * 100))}%` : '0%';

  const li = document.createElement('li');
  li.className = String(event.status || '');
  const detail = totalBytes
    ? `${formatBytes(currentBytes)} / ${formatBytes(totalBytes)} ${event.item || ''}`
    : event.item || event.code || '';
  li.innerHTML = `<span>${event.phase || ''}</span><span>${event.status || ''}</span><span>${detail}</span>`;
  events.prepend(li);
}

modeButtons.forEach((button) => button.addEventListener('click', () => setMode(button.dataset.mode)));
mavenRunnerButtons.forEach((button) => button.addEventListener('click', () => {
  currentMavenRunner = button.dataset.mavenRunner;
  mavenRunnerButtons.forEach((item) => item.classList.toggle('active', item === button));
}));
document.querySelector('#ecosystem').addEventListener('change', () => setMode(currentMode));
document.querySelector('#publishInputType').addEventListener('change', () => setMode(currentMode));

form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (stream) stream.close();
  streamFinished = false;
  events.innerHTML = '';
  const job = {
    command: currentMode,
    args: cliArgs(),
    username: currentMode === 'publish' ? value('username') : '',
    password: currentMode === 'publish' ? value('password') : '',
  };
  fetch('/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(job),
  })
    .then((response) => {
      if (!response.ok) throw new Error(`job create failed: HTTP ${response.status}`);
      return response.json();
    })
    .then(({ id }) => openEventStream(id))
    .catch((error) => addEvent({ phase: 'process', status: 'failed', item: error.message }));
});

function openEventStream(id) {
  stream = new EventSource(`/events?job=${encodeURIComponent(id)}`);
  stream.onmessage = (message) => {
    let payload;
    try {
      payload = JSON.parse(message.data);
    } catch {
      addEvent({ phase: 'log', status: 'stdout', item: message.data });
      return;
    }
    if (payload.phase === 'process' && payload.status === 'closed') {
      streamFinished = true;
      addEvent({
        phase: 'process',
        status: payload.code === 0 ? 'completed' : 'failed',
        code: payload.code,
      });
      stream.close();
      return;
    }
    addEvent(payload);
  };
  stream.onerror = () => {
    if (streamFinished) return;
    addEvent({ phase: 'process', status: 'stream-error' });
    stream.close();
  };
}

setMode(currentMode);

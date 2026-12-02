// session-board: 이 PC 의 CPU · 메모리 · GPU 사용량 (실시간 보드의 「PC 사용량」).
// Copyright (c) 2026 JINO. MIT License. 의존성 없음 (Node 18+).
// 보드를 보는 동안만 2초마다 잰다. 아무도 보지 않으면 측정과 GPU 조회 프로세스를 멈춘다.
// GPU 는 nvidia-smi 를 먼저 쓰고, 없으면 Windows 성능 카운터로 읽는다. 둘 다 안 되면 GPU 칸은 비운다.
import os from 'node:os'
import { spawn } from 'node:child_process'

const STEP = 2000            // 재는 간격
const KEEP = 90              // 그래프에 남길 개수 (2초 x 90 = 3분)
const IDLE = 15000           // 이만큼 아무도 보지 않으면 멈춘다
const MiB = 1024 * 1024

const cpuTimes = () => os.cpus().reduce((a, c) => {
  const t = c.times
  a.idle += t.idle
  a.total += t.user + t.nice + t.sys + t.irq + t.idle
  return a
}, { idle: 0, total: 0 })
const round1 = v => v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10
const push = (arr, v) => { arr.push(round1(v)); if (arr.length > KEEP) arr.shift() }
const num = x => { const s = String(x || '').trim(); if (!s || /N\/A|Not Supported|\[/i.test(s)) return null; const n = Number(s); return Number.isFinite(n) ? n : null }

// 줄 단위로 읽는다.
function lines(stream, fn) {
  let buf = ''
  stream.setEncoding('utf8')
  stream.on('data', chunk => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '')
      buf = buf.slice(i + 1)
      if (line.trim()) fn(line)
    }
  })
  stream.on('error', () => {})
}

// Windows 성능 카운터로 GPU 를 읽는 PowerShell. 첫 줄에 이름과 전용 메모리 크기, 그 뒤로 2초쯤마다 사용률과 쓰는 메모리.
// 엔진(3D, 복사, 동영상 등)마다 프로세스 몫을 더하고, 가장 바쁜 엔진 값을 쓴다 (작업 관리자와 같은 방식).
const COUNTER_PS = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$v = Get-CimInstance Win32_VideoController | Select-Object -First 1
$t = 0
Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\0*' | ForEach-Object { $q = $_.'HardwareInformation.qwMemorySize'; if ($q -and [double]$q -gt $t) { $t = [double]$q } }
"G|$($v.Name)|$t"
while ($true) {
  $e = @{}
  foreach ($s in (Get-Counter '\GPU Engine(*)\Utilization Percentage').CounterSamples) { if ($s.InstanceName -match 'luid_\w+_phys_\d+_eng_\d+') { $k = $matches[0]; $e[$k] = $e[$k] + $s.CookedValue } }
  $u = 0; foreach ($x in $e.Values) { if ($x -gt $u) { $u = $x } }
  $m = 0; foreach ($s in (Get-Counter '\GPU Adapter Memory(*)\Dedicated Usage').CounterSamples) { $m += $s.CookedValue }
  "U|$([math]::Round([math]::Min($u, 100), 1))|$m|$($e.Count)"
  Start-Sleep -Seconds 1
}`

export function createSampler({ gpuMode: forced } = {}) {
  const list = os.cpus()
  const cpuInfo = { name: String(list[0] && list[0].model || '').trim(), threads: list.length }
  let timer = null, lastTouch = 0, prev = null, cpuPct = null, at = ''
  let hist = { cpu: [], mem: [] }
  const gpus = new Map()
  // GPU 를 읽는 방법: '' 아직 모름 → nvidia → counters → none
  let mode = forced || '', gpuProc = null, gpuNote = ''

  const gpu = index => {
    let g = gpus.get(index)
    if (!g) { g = { index, name: '', pct: null, memUsed: null, memTotal: null, temp: null, hist: { pct: [], mem: [] } }; gpus.set(index, g) }
    return g
  }

  function tick() {
    if (Date.now() - lastTouch > IDLE) return stop()
    const now = cpuTimes()
    if (prev && now.total > prev.total) cpuPct = Math.max(0, Math.min(100, 100 * (1 - (now.idle - prev.idle) / (now.total - prev.total))))
    prev = now
    push(hist.cpu, cpuPct)
    const total = os.totalmem(), free = os.freemem()
    push(hist.mem, (total - free) / total * 100)
    for (const g of gpus.values()) { push(g.hist.pct, g.pct); push(g.hist.mem, g.memTotal ? g.memUsed / g.memTotal * 100 : null) }
    at = new Date().toISOString()
  }

  function watch(p, onLine, onFail) {
    let got = false, done = false
    lines(p.stdout, line => { if (onLine(line)) got = true })
    const end = () => {
      if (done) return
      done = true
      if (gpuProc === p) gpuProc = null
      // 한 줄도 못 읽고 스스로 끝났으면 이 방법은 이 PC 에서 안 된다 (멈추려고 끈 것은 빼고).
      if (!got && !p.stoppedByBoard) onFail()
    }
    p.on('error', end)
    p.on('exit', end)
    gpuProc = p
  }

  function startNvidia() {
    const args = ['--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits', '-l', String(STEP / 1000)]
    let p
    try { p = spawn('nvidia-smi', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }) } catch { return fallback() }
    watch(p, line => {
      const f = line.split(',').map(s => s.trim())
      if (f.length < 6 || num(f[0]) == null) return false
      mode = 'nvidia'
      const g = gpu(num(f[0])), used = num(f[3]), all = num(f[4])
      Object.assign(g, { name: f[1], pct: num(f[2]), memUsed: used == null ? null : used * MiB, memTotal: all == null ? null : all * MiB, temp: num(f[5]) })
      return true
    }, fallback)
  }

  function startCounters() {
    if (process.platform !== 'win32') return none()
    let p
    try { p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', COUNTER_PS], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }) } catch { return none() }
    let misses = 0
    watch(p, line => {
      const f = line.split('|')
      const g = gpu(0)
      if (f[0] === 'G') { g.name = f[1] || 'GPU'; g.memTotal = num(f[2]) || null; return false }
      // 엔진 카운터가 하나도 없으면 읽은 것으로 치지 않고, 세 번 거듭되면 이 방법을 그만둔다 (카운터 이름이 다른 Windows 등).
      if (f[0] !== 'U') return false
      if (!num(f[3])) { if (++misses >= 3 && mode !== 'counters') { p.kill(); none() } return false }
      mode = 'counters'
      g.pct = num(f[1]); g.memUsed = num(f[2])
      return true
    }, none)
  }

  function fallback() { if (mode === 'nvidia' || mode === '') { mode = 'counters'; if (timer) startCounters() } }
  function none() { mode = 'none'; gpus.clear(); gpuNote = '이 PC 에서는 GPU 사용량을 읽을 수 없어요. NVIDIA 그래픽카드(nvidia-smi)이거나 Windows 여야 해요.' }

  function startGpu() {
    if (gpuProc || mode === 'none') return
    if (mode === 'counters') startCounters()
    else startNvidia()
  }

  function start() {
    hist = { cpu: [], mem: [] }
    for (const g of gpus.values()) g.hist = { pct: [], mem: [] }
    prev = cpuTimes()
    tick()
    timer = setInterval(tick, STEP)
    timer.unref()
    startGpu()
  }

  function stop() {
    if (timer) clearInterval(timer)
    timer = null
    if (gpuProc) { const p = gpuProc; gpuProc = null; p.stoppedByBoard = true; try { p.kill() } catch {} }
  }

  return {
    // 보드가 자료를 가져갈 때마다 부른다. 멈춰 있었으면 다시 잰다.
    touch() { lastTouch = Date.now(); if (!timer) start() },
    stop,
    snapshot() {
      const total = os.totalmem(), free = os.freemem()
      return {
        at,
        cpu: { pct: round1(cpuPct), ...cpuInfo },
        mem: { used: total - free, total },
        gpu: [...gpus.values()].filter(g => g.name || g.pct != null).map(g => ({ ...g, pct: round1(g.pct) })),
        gpuNote: mode === 'none' ? gpuNote : '',
        hist,
        step: STEP,
      }
    },
  }
}

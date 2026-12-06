import { buildMusicXmlSchedule } from './musicXmlSchedule.js'
import {
  midiPortIdFromInstrument,
  scheduleMidiNote,
  silenceMidiOutput,
} from './midiSession.js'

function isMidiInstrument(id) {
  return midiPortIdFromInstrument(id) !== ''
}

export const AUDIO_INSTRUMENT_SYNTH = 'synth'
export const AUDIO_INSTRUMENT_PIANO = 'piano'
export const AUDIO_INSTRUMENT_VIOLIN = 'violin'
export const AUDIO_INSTRUMENT_VIBRAPHONE = 'vibraphone'
export const AUDIO_INSTRUMENT_CLARINET = 'clarinet'
export const AUDIO_INSTRUMENTS = [
  { value: AUDIO_INSTRUMENT_SYNTH, label: '电子' },
  { value: AUDIO_INSTRUMENT_PIANO, label: '钢琴' },
  { value: AUDIO_INSTRUMENT_VIOLIN, label: '小提琴' },
  { value: AUDIO_INSTRUMENT_VIBRAPHONE, label: '颤音琴' },
  { value: AUDIO_INSTRUMENT_CLARINET, label: '单簧管' },
]

function noteUrls(notes) {
  return Object.fromEntries(notes.map((note) => [note, `${note}.mp3`]))
}

/**
 * 采样音色。文件在 public/audio/<id>/，第一次选用时加载。
 * 小提琴约每三到四个半音一档，颤音琴每小三度一档，单簧管用原采样音高，其余音高由采样移调。
 */
const SAMPLED_INSTRUMENTS = {
  [AUDIO_INSTRUMENT_PIANO]: {
    urls: noteUrls(['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7']),
    release: 1.2,
    volume: -4,
  },
  [AUDIO_INSTRUMENT_VIOLIN]: {
    urls: noteUrls([
      'A3', 'C4', 'E4', 'G4',
      'A4', 'C5', 'E5', 'G5',
      'A5', 'C6', 'E6', 'G6',
      'A6', 'C7',
    ]),
    release: 0.45,
    volume: -8,
  },
  [AUDIO_INSTRUMENT_VIBRAPHONE]: {
    urls: noteUrls([
      'C2', 'Eb2', 'Gb2', 'A2',
      'C3', 'Eb3', 'Gb3', 'A3',
      'C4', 'Eb4', 'Gb4', 'A4',
      'C5', 'Eb5', 'Gb5', 'A5',
      'C6', 'Eb6', 'Gb6', 'A6',
      'C7',
    ]),
    release: 1.5,
    volume: -4,
  },
  [AUDIO_INSTRUMENT_CLARINET]: {
    urls: {
      D3: 'D3.mp3',
      F3: 'F3.mp3',
      'A#3': 'As3.mp3',
      D4: 'D4.mp3',
      F4: 'F4.mp3',
      'A#4': 'As4.mp3',
      D5: 'D5.mp3',
      F5: 'F5.mp3',
      'A#5': 'As5.mp3',
      D6: 'D6.mp3',
      'F#6': 'Fs6.mp3',
    },
    release: 0.35,
    volume: -8,
  },
}

/** @type {typeof import('tone') | null} */
let Tone = null
/** @type {import('tone').PolySynth | null} */
let synth = null
/** @type {Map<string, import('tone').Sampler>} */
const samplers = new Map()
/** @type {Map<string, Promise<import('tone').Sampler | null>>} */
const samplerLoads = new Map()
let samplerLoadCount = 0
/** destroy 之后，进行中的采样加载不再挂回播放器 */
let playerEpoch = 0
/** @type {import('tone').Part | null} */
let part = null
/** @type {number | null} */
let endEventId = null

let durationSec = 0
/** 日程按这个 BPM 记成 tick，之后只改 Transport.bpm 来变速 */
const SCHEDULE_BPM = 120
/** 谱面起始速度。0 表示还没加载 */
let scoreBpm = 100
/** 用户选择的速度。0 表示跟谱面起始速度 */
let playbackBpm = 0
/** @type {Array<{ time: number, duration: number, midi: number, measureIndex?: number, beatSec?: number }>} */
let scheduleEvents = []
/** @type {Array<{ measureIndex: number, startSec: number, endSec: number, beatSec: number, beats: number }>} */
let scheduleMeasures = []
let scheduleMeasureCount = 0
let ready = false
let loading = false
let instrumentLoading = false
/** @type {'synth' | 'piano' | 'violin' | 'vibraphone' | 'clarinet' | string} */
let instrument = AUDIO_INSTRUMENT_SYNTH
/** @type {'stopped' | 'playing' | 'paused'} */
let playState = 'stopped'
/** @type {((state: string) => void) | null} */
let stateListener = null
/** @type {((ratio: number) => void) | null} */
let progressListener = null
let progressRaf = 0
let loadToken = 0

async function ensureTone() {
  if (Tone) return Tone
  Tone = await import('tone')
  return Tone
}

function emitState(next) {
  playState = next
  if (stateListener) stateListener(next)
}

function emitProgress(ratio) {
  if (progressListener) {
    progressListener(Math.max(0, Math.min(1, ratio)))
  }
}

function stopProgressLoop() {
  if (progressRaf) {
    cancelAnimationFrame(progressRaf)
    progressRaf = 0
  }
}

function playbackRate() {
  const score = Math.max(1, scoreBpm)
  const play = playbackBpm > 0 ? playbackBpm : score
  return play / score
}

function ticksPerScheduleSecond() {
  const ppq = Tone.getTransport().PPQ || 192
  return ppq * (SCHEDULE_BPM / 60)
}

/** 谱面秒。Transport.seconds 是墙上时间，不跟 BPM 走，所以用 tick 换算。 */
function readScheduleSeconds() {
  if (!Tone) return 0
  return Tone.getTransport().ticks / ticksPerScheduleSecond()
}

function writeScheduleSeconds(sec) {
  if (!Tone) return
  Tone.getTransport().ticks = Math.max(0, Number(sec) || 0) * ticksPerScheduleSecond()
}

function applyPlaybackTempo() {
  if (!Tone) return
  Tone.getTransport().bpm.value = SCHEDULE_BPM * playbackRate()
}

/**
 * @param {number} nextScoreBpm
 * @param {number} nextPlaybackBpm
 */
export function setScorePlaybackTempo(nextScoreBpm, nextPlaybackBpm) {
  const score = Number(nextScoreBpm)
  if (Number.isFinite(score) && score > 0) scoreBpm = score
  const play = Number(nextPlaybackBpm)
  playbackBpm = Number.isFinite(play) && play > 0 ? play : 0
  applyPlaybackTempo()
}

function tickProgress() {
  progressRaf = 0
  if (!Tone || !ready || durationSec <= 0) return
  emitProgress(readScheduleSeconds() / durationSec)
  if (playState === 'playing') {
    progressRaf = requestAnimationFrame(tickProgress)
  }
}

function startProgressLoop() {
  stopProgressLoop()
  progressRaf = requestAnimationFrame(tickProgress)
}

function clearPart() {
  if (!Tone) return
  if (endEventId != null) {
    try {
      Tone.getTransport().clear(endEventId)
    } catch {
      /* ignore */
    }
    endEventId = null
  }
  if (part) {
    try {
      part.dispose()
    } catch {
      /* ignore */
    }
    part = null
  }
}

function ensureSynth() {
  if (!Tone) return null
  if (!synth) {
    synth = new Tone.PolySynth(Tone.Synth, {
      oscillator: { type: 'triangle8' },
      envelope: {
        attack: 0.01,
        decay: 0.2,
        sustain: 0.35,
        release: 0.4,
      },
    }).toDestination()
    synth.volume.value = -8
  }
  return synth
}

function isSampledInstrument(id) {
  return Object.prototype.hasOwnProperty.call(SAMPLED_INSTRUMENTS, id)
}

function resolveInstrument(id) {
  if (isSampledInstrument(id) || isMidiInstrument(id) || id === AUDIO_INSTRUMENT_SYNTH) {
    return id
  }
  return AUDIO_INSTRUMENT_SYNTH
}

function sampleBaseUrl(id) {
  const base = import.meta.env.BASE_URL || '/'
  return `${base}audio/${id}/`
}

async function ensureSampler(id) {
  const ready = samplers.get(id)
  if (ready) return ready
  const pending = samplerLoads.get(id)
  if (pending) return pending
  const spec = SAMPLED_INSTRUMENTS[id]
  if (!spec) return null
  const epoch = playerEpoch
  samplerLoadCount += 1
  instrumentLoading = true
  const job = (async () => {
    await ensureTone()
    const sampler = new Tone.Sampler({
      urls: spec.urls,
      baseUrl: sampleBaseUrl(id),
      release: spec.release,
    }).toDestination()
    sampler.volume.value = spec.volume
    await Tone.loaded()
    if (epoch !== playerEpoch) {
      try {
        sampler.dispose()
      } catch {
        /* ignore */
      }
      return null
    }
    samplers.set(id, sampler)
    return sampler
  })()
  samplerLoads.set(id, job)
  try {
    return await job
  } finally {
    if (samplerLoads.get(id) === job) samplerLoads.delete(id)
    samplerLoadCount = Math.max(0, samplerLoadCount - 1)
    instrumentLoading = samplerLoadCount > 0
  }
}

function releaseAllVoices() {
  try {
    if (synth) synth.releaseAll()
  } catch {
    /* ignore */
  }
  for (const sampler of samplers.values()) {
    try {
      sampler.releaseAll()
    } catch {
      /* ignore */
    }
  }
  if (isMidiInstrument(instrument)) {
    silenceMidiOutput(midiPortIdFromInstrument(instrument))
  }
}

function triggerNote(midi, duration, time) {
  if (!Tone) return
  const scaled = Math.max(0.02, (Number(duration) || 0) / Math.max(0.05, playbackRate()))
  if (isMidiInstrument(instrument)) {
    const delay = time - Tone.now()
    scheduleMidiNote(midiPortIdFromInstrument(instrument), midi, scaled, delay)
    return
  }
  const sampler = samplers.get(instrument)
  if (sampler) {
    const note = Tone.Frequency(midi, 'midi').toNote()
    sampler.triggerAttackRelease(note, scaled, time)
    return
  }
  const active = ensureSynth()
  if (!active) return
  const freq = Tone.Frequency(midi, 'midi').toFrequency()
  active.triggerAttackRelease(freq, scaled, time)
}

function onTransportEnd() {
  if (!Tone) return
  Tone.getTransport().pause()
  writeScheduleSeconds(0)
  releaseAllVoices()
  emitProgress(0)
  emitState('stopped')
  stopProgressLoop()
}

function readProgressRatio() {
  if (!Tone || durationSec <= 0) return 0
  return Math.max(0, Math.min(1, readScheduleSeconds() / durationSec))
}

/**
 * @param {string} xmlString
 * @param {{ transposeSemitones?: number, resume?: boolean, resumeRatio?: number }} [options]
 */
export async function loadScoreAudio(xmlString, options = {}) {
  const token = ++loadToken
  const wasPlaying = playState === 'playing' || options.resume === true
  const resumeRatio =
    options.resumeRatio != null
      ? Math.max(0, Math.min(1, Number(options.resumeRatio) || 0))
      : wasPlaying
        ? readProgressRatio()
        : 0

  loading = true
  ready = false
  try {
    if (Tone) {
      Tone.getTransport().pause()
      releaseAllVoices()
    }
    const schedule = buildMusicXmlSchedule(xmlString, options)
    if (token !== loadToken) return { ready: false }

    await ensureTone()
    if (token !== loadToken) return { ready: false }

    ensureSynth()
    if (isSampledInstrument(instrument)) {
      await ensureSampler(instrument)
      if (token !== loadToken) return { ready: false }
    }

    scoreBpm = Number(schedule.bpm) > 0 ? Number(schedule.bpm) : 100
    if (options.playbackBpm === null) playbackBpm = 0
    else if (options.playbackBpm != null && Number(options.playbackBpm) > 0) {
      playbackBpm = Number(options.playbackBpm)
    }

    const transport = Tone.getTransport()
    transport.pause()
    transport.bpm.value = SCHEDULE_BPM
    clearPart()
    durationSec = schedule.durationSec
    scheduleMeasures = Array.isArray(schedule.measures) ? schedule.measures : []
    scheduleMeasureCount = Number(schedule.measureCount) > 0 ? Math.trunc(Number(schedule.measureCount)) : 0
    scheduleEvents = schedule.events.map((ev) => ({
      time: ev.time,
      duration: ev.duration,
      midi: ev.midi,
      measureIndex: Number.isFinite(Number(ev.measureIndex)) ? Math.trunc(Number(ev.measureIndex)) : 0,
      pass: Number.isFinite(Number(ev.pass)) ? Math.trunc(Number(ev.pass)) : 0,
      firstPass: ev.firstPass !== false,
      measurePos: Number(ev.measurePos) || 0,
      measureSpan: Number(ev.measureSpan) || 0,
      beatSec: Number(ev.beatSec) > 0 ? Number(ev.beatSec) : 0,
    }))

    part = new Tone.Part((time, value) => {
      if (!value) return
      triggerNote(value.midi, value.duration, time)
    }, scheduleEvents)

    part.start(0)
    transport.loop = false
    endEventId = transport.scheduleOnce(() => {
      onTransportEnd()
    }, durationSec)

    ready = true
    const startAt =
      resumeRatio > 0
        ? Math.min(durationSec * resumeRatio, Math.max(0, durationSec - 0.05))
        : 0
    writeScheduleSeconds(startAt)
    applyPlaybackTempo()
    emitProgress(durationSec > 0 ? startAt / durationSec : 0)

    if (wasPlaying && startAt < durationSec - 0.02) {
      await Tone.start()
      Tone.getTransport().start()
      emitState('playing')
      startProgressLoop()
    } else {
      emitState(startAt > 0 ? 'paused' : 'stopped')
      stopProgressLoop()
    }

    return {
      ready: true,
      durationSec,
      events: scheduleEvents,
      measures: scheduleMeasures,
      measureCount: scheduleMeasureCount,
      bpm: scoreBpm,
    }
  } finally {
    if (token === loadToken) loading = false
  }
}

export async function playScoreAudio() {
  if (!ready || !Tone) return
  if (isSampledInstrument(instrument)) {
    await ensureSampler(instrument)
  } else if (!isMidiInstrument(instrument)) {
    ensureSynth()
  }
  await Tone.start()
  if (readScheduleSeconds() >= durationSec - 0.02) {
    writeScheduleSeconds(0)
  }
  Tone.getTransport().start()
  emitState('playing')
  startProgressLoop()
}

export async function pauseScoreAudio() {
  if (!Tone) return
  Tone.getTransport().pause()
  releaseAllVoices()
  if (playState === 'playing') {
    emitState('paused')
  }
  stopProgressLoop()
  if (durationSec > 0) {
    emitProgress(readScheduleSeconds() / durationSec)
  }
}

export async function stopScoreAudio() {
  if (!Tone) return
  Tone.getTransport().pause()
  writeScheduleSeconds(0)
  releaseAllVoices()
  emitProgress(0)
  emitState('stopped')
  stopProgressLoop()
}

/**
 * @param {number} ratio 0~1
 * @param {{ resume?: boolean }} [opts]
 */
export async function seekScoreAudio(ratio, opts = {}) {
  if (!Tone || !ready || durationSec <= 0) return
  const wasPlaying = playState === 'playing' || opts.resume === true
  const next = Math.max(0, Math.min(1, Number(ratio) || 0)) * durationSec
  Tone.getTransport().pause()
  releaseAllVoices()
  writeScheduleSeconds(next)
  emitProgress(next / durationSec)
  if (wasPlaying && next < durationSec - 0.02) {
    await Tone.start()
    Tone.getTransport().start()
    emitState('playing')
    startProgressLoop()
  } else if (next >= durationSec - 0.02) {
    emitState('stopped')
    stopProgressLoop()
  } else {
    emitState(playState === 'stopped' ? 'stopped' : 'paused')
    stopProgressLoop()
  }
}

/**
 * @param {'synth' | 'piano' | 'violin' | 'vibraphone' | 'clarinet' | string} id `midi:` 前缀表示电子琴输出端口
 */
export async function setScoreAudioInstrument(id) {
  const next = resolveInstrument(id)
  if (next === instrument) {
    return { instrument, loading: false }
  }
  if (isSampledInstrument(next)) {
    await ensureSampler(next)
  } else if (next === AUDIO_INSTRUMENT_SYNTH) {
    ensureSynth()
  }
  releaseAllVoices()
  instrument = next
  return { instrument, loading: false }
}

export function getScoreAudioInstrument() {
  return instrument
}

export function getScoreAudioSchedule() {
  return {
    events: scheduleEvents,
    measures: scheduleMeasures,
    measureCount: scheduleMeasureCount,
    durationSec,
  }
}

/** 当前播放位置（秒）。未加载时为 0。 */
export function getScoreAudioSeconds() {
  if (!Tone || !ready) return 0
  return Math.max(0, readScheduleSeconds())
}

export function destroyScoreAudio() {
  loadToken += 1
  playerEpoch += 1
  stopProgressLoop()
  if (Tone) {
    try {
      Tone.getTransport().stop()
      writeScheduleSeconds(0)
    } catch {
      /* ignore */
    }
  }
  clearPart()
  releaseAllVoices()
  if (synth) {
    try {
      synth.dispose()
    } catch {
      /* ignore */
    }
    synth = null
  }
  for (const sampler of samplers.values()) {
    try {
      sampler.dispose()
    } catch {
      /* ignore */
    }
  }
  samplers.clear()
  samplerLoads.clear()
  samplerLoadCount = 0
  scheduleEvents = []
  scheduleMeasures = []
  scheduleMeasureCount = 0
  durationSec = 0
  scoreBpm = 100
  playbackBpm = 0
  ready = false
  loading = false
  instrumentLoading = false
  instrument = AUDIO_INSTRUMENT_SYNTH
  emitProgress(0)
  emitState('stopped')
}

export function getScoreAudioState() {
  return {
    ready,
    loading,
    instrumentLoading,
    instrument,
    playing: playState === 'playing',
    paused: playState === 'paused',
    playState,
    durationSec,
    events: scheduleEvents,
    measures: scheduleMeasures,
    measureCount: scheduleMeasureCount,
    progress: readProgressRatio(),
  }
}

/** @param {(state: string) => void} cb */
export function onScoreAudioState(cb) {
  stateListener = typeof cb === 'function' ? cb : null
}

/** @param {(ratio: number) => void} cb */
export function onScoreAudioProgress(cb) {
  progressListener = typeof cb === 'function' ? cb : null
}

#!/usr/bin/env swift
// Original 4-Movement Promotional Trailer Soundtrack Composer for O-Machine Minecraft Showcase.
//
// Renders a lush, royalty-free 96 BPM stereo score offline using macOS built-in CoreAudio
// studio instruments (`AVAudioUnitSampler` + Apple `gs_instruments.dls`):
//   - Track 0: Acoustic Grand Piano (warm melodic lead + lush add9 chords)
//   - Track 1: Marimba (playful Minecraft-inspired rhythmic arpeggios)
//   - Track 2: Warm Strings Ensemble (cinematic harmonic swells)
//   - Track 3: Acoustic / Fingered Bass (warm foundation & heroic drive)
//   - Track 4: Celesta (sparkling sunset & night highlight tones)
//   - Track 5: Soft Percussion (GM Drum Bank 0x78: gentle shaker/kick pulse in Acts II–III)
//
// Usage:
//   swift compose_trailer_bgm.swift <out_wav_path> [duration_sec=84]

import AVFoundation
import Foundation

struct NoteEvent {
    let timeSec: Double
    let durationSec: Double
    let track: Int
    let note: UInt8
    let velocity: UInt8
}

struct MidiTrigger {
    let sampleFrame: Int64
    let track: Int
    let isOn: Bool
    let note: UInt8
    let velocity: UInt8
}

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: swift compose_trailer_bgm.swift <out_wav> [duration_sec]\n", stderr)
    exit(1)
}

let outPath = CommandLine.arguments[1]
let totalDurationSec = CommandLine.arguments.count >= 3 ? (Double(CommandLine.arguments[2]) ?? 84.0) : 84.0
let sampleRate: Double = 48_000.0
let bpm: Double = 96.0
let beatSec: Double = 60.0 / bpm // 0.625 s per beat -> 2.500 s per 4/4 bar!

let soundbankURL = URL(fileURLWithPath: "/System/Library/Components/CoreAudio.component/Contents/Resources/gs_instruments.dls")
guard FileManager.default.fileExists(atPath: soundbankURL.path) else {
    fputs("ERROR: Apple CoreAudio soundbank not found at \(soundbankURL.path)\n", stderr)
    exit(1)
}

// MIDI note constants (F Major / D Minor — warm, wondrous, cinematic)
let F2: UInt8 = 41, G2: UInt8 = 43, A2: UInt8 = 45, Bb2: UInt8 = 46, C3: UInt8 = 48, D3: UInt8 = 50, E3: UInt8 = 52
let F3: UInt8 = 53, G3: UInt8 = 55, A3: UInt8 = 57, Bb3: UInt8 = 58, C4: UInt8 = 60, D4: UInt8 = 62, E4: UInt8 = 64
let F4: UInt8 = 65, G4: UInt8 = 67, A4: UInt8 = 69, Bb4: UInt8 = 70, C5: UInt8 = 72, D5: UInt8 = 74, E5: UInt8 = 76
let F5: UInt8 = 77, G5: UInt8 = 79, A5: UInt8 = 81, C6: UInt8 = 84

var events: [NoteEvent] = []

func addNote(_ bar: Double, _ beat: Double, _ durBeats: Double, track: Int, note: UInt8, vel: UInt8) {
    let t = (bar * 4.0 + beat) * beatSec
    if t >= totalDurationSec - 0.5 { return }
    let d = min(durBeats * beatSec, max(0.08, totalDurationSec - t - 0.15))
    events.append(NoteEvent(timeSec: t, durationSec: d, track: track, note: note, velocity: vel))
}

func addChord(_ bar: Double, _ beat: Double, _ durBeats: Double, track: Int, notes: [UInt8], vel: UInt8, strumBeats: Double = 0.03) {
    for (i, n) in notes.enumerated() {
        addNote(bar, beat + Double(i) * strumBeats, durBeats - Double(i) * strumBeats * 0.5, track: track, note: n, vel: vel)
    }
}

struct BarHarmony {
    let bass: UInt8
    let chord: [UInt8]
    let arp: [UInt8]
    let lead: [(Double, UInt8, Double)] // (beat, note, durBeats)
}

// 4-Bar Progression A: Warm Sunset Wonder (Fmaj9 -> Dm9 -> Bbmaj7 -> C9sus4)
let progWonder: [BarHarmony] = [
    BarHarmony(bass: F2, chord: [F3, A3, C4, G4], arp: [F4, A4, C5, G5, C5, A4, G4, A4], lead: [(0.0, C5, 1.5), (1.5, A4, 1.0), (2.5, G4, 1.4)]),
    BarHarmony(bass: D3, chord: [D3, F3, A3, E4], arp: [D4, F4, A4, E5, A4, F4, E4, F4], lead: [(0.0, A4, 1.5), (1.5, F4, 1.0), (2.5, E4, 1.4)]),
    BarHarmony(bass: Bb2, chord: [Bb3, D4, F4, A4], arp: [Bb4, D5, F5, A5, F5, D5, C5, A4], lead: [(0.0, D5, 1.5), (1.5, C5, 1.0), (2.5, A4, 1.4)]),
    BarHarmony(bass: C3, chord: [C4, F4, G4, Bb4], arp: [C5, F5, G5, C6, G5, F5, E5, C5], lead: [(0.0, G4, 2.0), (2.0, A4, 1.0), (3.0, Bb4, 0.9)]),
]

// 4-Bar Progression B: Lively Co-op Momentum (F -> C/E -> Dm7 -> Bbmaj7)
let progCoop: [BarHarmony] = [
    BarHarmony(bass: F2, chord: [F3, A3, C4, F4], arp: [F4, C5, A4, F5, C5, A4, G4, C5], lead: [(0.0, A4, 0.9), (1.0, C5, 0.9), (2.0, F5, 1.4), (3.5, E5, 0.45)]),
    BarHarmony(bass: E3, chord: [E3, G3, C4, E4], arp: [G4, C5, E5, G5, E5, C5, G4, C5], lead: [(0.0, E5, 1.2), (1.5, D5, 0.9), (2.5, C5, 1.4)]),
    BarHarmony(bass: D3, chord: [D3, F3, A3, C4], arp: [D4, A4, F4, C5, A4, F4, E4, A4], lead: [(0.0, D5, 0.9), (1.0, C5, 0.9), (2.0, A4, 1.4), (3.5, G4, 0.45)]),
    BarHarmony(bass: Bb2, chord: [Bb3, D4, F4, C5], arp: [Bb4, D5, F5, G5, F5, D5, C5, Bb4], lead: [(0.0, F4, 1.0), (1.0, G4, 1.0), (2.0, A4, 1.8)]),
]

// 4-Bar Progression C: Heroic Build Under Fire & Midnight Rescue (Dm -> Bb -> F -> C)
let progHeroic: [BarHarmony] = [
    BarHarmony(bass: D3, chord: [D3, A3, D4, F4], arp: [D4, F4, A4, D5, A4, F4, A4, D5], lead: [(0.0, F5, 1.2), (1.5, E5, 0.5), (2.0, D5, 1.2), (3.25, C5, 0.7)]),
    BarHarmony(bass: Bb2, chord: [Bb2, F3, Bb3, D4], arp: [Bb4, D5, F5, Bb4, D5, F5, G5, F5], lead: [(0.0, D5, 1.5), (1.5, F5, 1.0), (2.5, G5, 1.4)]),
    BarHarmony(bass: F2, chord: [F3, C4, F4, A4], arp: [F4, A4, C5, F5, C5, A4, C5, F5], lead: [(0.0, A5, 1.5), (1.5, G5, 1.0), (2.5, F5, 1.4)]),
    BarHarmony(bass: C3, chord: [C3, G3, C4, E4], arp: [C5, E5, G5, C6, G5, E5, D5, C5], lead: [(0.0, E5, 1.5), (1.5, D5, 0.9), (2.5, C5, 0.9), (3.5, E5, 0.45)]),
]

let totalBars = Int(ceil(totalDurationSec / (4.0 * beatSec)))

for barIdx in 0..<totalBars {
    let b = Double(barIdx)
    // Scale energy curve proportionally across whatever totalDurationSec is requested!
    let frac = (b * 4.0 * beatSec) / totalDurationSec

    if frac < 0.22 {
        // ACT I: Cold Open & Sunset Wonder (Warm solo piano + celesta sparkle + soft pad from bar 2)
        let h = progWonder[barIdx % progWonder.count]
        addChord(b, 0.0, 3.8, track: 0, notes: h.chord, vel: 68, strumBeats: 0.06)
        addNote(b, 0.0, 3.8, track: 0, note: h.bass, vel: 62)
        for (bt, n, d) in h.lead {
            addNote(b, bt, d, track: 0, note: n, vel: 72)
        }
        // Sparkling celesta accents on beats 0 & 2.5
        addNote(b, 0.0, 1.8, track: 4, note: h.arp[2], vel: 54)
        addNote(b, 2.5, 1.4, track: 4, note: h.arp[3], vel: 48)
        if barIdx >= 2 {
            addChord(b, 0.0, 4.0, track: 2, notes: [h.chord[0], h.chord[2]], vel: 44, strumBeats: 0.0)
        }
    } else if frac < 0.50 {
        // ACT II: Farming, Cooking & Crafting (Playful Marimba arpeggios + Bass + Light groove!)
        let h = progCoop[barIdx % progCoop.count]
        addChord(b, 0.0, 2.0, track: 0, notes: h.chord, vel: 72, strumBeats: 0.03)
        addChord(b, 2.0, 1.9, track: 0, notes: h.chord, vel: 60, strumBeats: 0.03)
        for (bt, n, d) in h.lead {
            addNote(b, bt, d, track: 0, note: n, vel: 78)
        }
        // Crisp 8th-note marimba arpeggio
        for step in 0..<8 {
            let vel: UInt8 = (step % 2 == 0) ? 74 : 58
            addNote(b, Double(step) * 0.5, 0.42, track: 1, note: h.arp[step % h.arp.count], vel: vel)
        }
        // Warm fingered bass on beats 0, 1.5, 2.5
        addNote(b, 0.0, 1.4, track: 3, note: h.bass, vel: 76)
        addNote(b, 1.5, 0.9, track: 3, note: h.bass, vel: 64)
        addNote(b, 2.5, 1.4, track: 3, note: h.bass + 7, vel: 68)
        // Soft warm strings pad
        addChord(b, 0.0, 4.0, track: 2, notes: [h.chord[0], h.chord[1], h.chord[2]], vel: 52, strumBeats: 0.0)
        // Gentle shaker + soft kick pulse (GM percussion: 36=Kick, 42=Closed HH, 70=Maracas/Shaker)
        addNote(b, 0.0, 0.2, track: 5, note: 36, vel: 66)
        addNote(b, 2.0, 0.2, track: 5, note: 36, vel: 56)
        for step in 0..<8 {
            addNote(b, Double(step) * 0.5, 0.15, track: 5, note: 42, vel: step % 2 == 0 ? 44 : 30)
        }
    } else if frac < 0.82 {
        // ACT III: Building Under Fire & Midnight Rescue (Heroic energy, driving strings & pulse!)
        let h = progHeroic[barIdx % progHeroic.count]
        addChord(b, 0.0, 1.5, track: 0, notes: h.chord, vel: 82, strumBeats: 0.02)
        addChord(b, 1.5, 1.0, track: 0, notes: h.chord, vel: 74, strumBeats: 0.02)
        addChord(b, 2.5, 1.4, track: 0, notes: h.chord, vel: 78, strumBeats: 0.02)
        for (bt, n, d) in h.lead {
            addNote(b, bt, d, track: 0, note: n, vel: 86)
            addNote(b, bt, d, track: 4, note: n, vel: 58)
        }
        // Driving 8th-note marimba momentum
        for step in 0..<8 {
            let vel: UInt8 = (step == 0 || step == 3 || step == 6) ? 84 : 64
            addNote(b, Double(step) * 0.5, 0.4, track: 1, note: h.arp[step % h.arp.count], vel: vel)
        }
        // Punchy heroic bass
        for step in [0.0, 1.0, 1.5, 2.0, 3.0, 3.5] {
            addNote(b, step, 0.45, track: 3, note: h.bass, vel: step == 0.0 || step == 2.0 ? 88 : 72)
        }
        // Rich full strings swell
        addChord(b, 0.0, 4.0, track: 2, notes: h.chord, vel: 68, strumBeats: 0.0)
        // Energetic crisp percussion groove (Kick 36 + Rim/Sidestick 37 + Closed HH 42)
        addNote(b, 0.0, 0.2, track: 5, note: 36, vel: 86)
        addNote(b, 1.5, 0.2, track: 5, note: 36, vel: 70)
        addNote(b, 2.0, 0.2, track: 5, note: 36, vel: 80)
        addNote(b, 1.0, 0.2, track: 5, note: 37, vel: 66)
        addNote(b, 3.0, 0.2, track: 5, note: 37, vel: 70)
        for step in 0..<8 {
            addNote(b, Double(step) * 0.5, 0.15, track: 5, note: 42, vel: step % 2 == 0 ? 54 : 38)
        }
    } else {
        // ACT IV: Camp Rest, Kill-Switch & Keynote Finale (Warm gentle resolution onto Fmaj9!)
        let isFinalBar = barIdx >= totalBars - 2
        if isFinalBar {
            if barIdx == totalBars - 2 {
                // Warm resolved Fmaj9 chord ringing cleanly into the end card
                addChord(b, 0.0, 6.5, track: 0, notes: [F2, F3, A3, C4, G4, A4, C5], vel: 70, strumBeats: 0.09)
                addChord(b, 0.0, 6.5, track: 2, notes: [F3, C4, A4], vel: 48, strumBeats: 0.0)
                addNote(b, 0.5, 5.5, track: 4, note: F5, vel: 56)
                addNote(b, 1.2, 4.8, track: 4, note: C6, vel: 46)
            }
        } else {
            let h = progWonder[barIdx % progWonder.count]
            addChord(b, 0.0, 3.8, track: 0, notes: h.chord, vel: 62, strumBeats: 0.07)
            addNote(b, 0.0, 3.8, track: 0, note: h.bass, vel: 56)
            addChord(b, 0.0, 4.0, track: 2, notes: [h.chord[0], h.chord[2]], vel: 44, strumBeats: 0.0)
            addNote(b, 0.0, 2.0, track: 4, note: h.arp[2], vel: 50)
            addNote(b, 2.0, 1.8, track: 4, note: h.arp[0], vel: 44)
        }
    }
}

// Convert note events into sample-accurate sorted MIDI triggers
var triggers: [MidiTrigger] = []
triggers.reserveCapacity(events.count * 2)
for ev in events {
    let onFrame = Int64(ev.timeSec * sampleRate)
    let offFrame = Int64((ev.timeSec + ev.durationSec) * sampleRate)
    triggers.append(MidiTrigger(sampleFrame: onFrame, track: ev.track, isOn: true, note: ev.note, velocity: ev.velocity))
    triggers.append(MidiTrigger(sampleFrame: offFrame, track: ev.track, isOn: false, note: ev.note, velocity: 0))
}
triggers.sort { a, b in
    if a.sampleFrame != b.sampleFrame { return a.sampleFrame < b.sampleFrame }
    return !a.isOn && b.isOn // note-off before note-on on same frame
}

let engine = AVAudioEngine()
let format = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 2)!

struct TrackSpec {
    let program: UInt8
    let bankMSB: UInt8
    let gainDb: Float
    let pan: Float
}

let specs: [TrackSpec] = [
    TrackSpec(program: 0,  bankMSB: UInt8(kAUSampler_DefaultMelodicBankMSB), gainDb: 0.0,  pan: -0.06), // Acoustic Grand Piano
    TrackSpec(program: 12, bankMSB: UInt8(kAUSampler_DefaultMelodicBankMSB), gainDb: -3.5, pan:  0.22), // Marimba
    TrackSpec(program: 49, bankMSB: UInt8(kAUSampler_DefaultMelodicBankMSB), gainDb: -7.0, pan: -0.18), // Warm Strings
    TrackSpec(program: 33, bankMSB: UInt8(kAUSampler_DefaultMelodicBankMSB), gainDb: -2.0, pan:  0.00), // Fingered Bass
    TrackSpec(program: 8,  bankMSB: UInt8(kAUSampler_DefaultMelodicBankMSB), gainDb: -5.5, pan:  0.28), // Celesta
    TrackSpec(program: 0,  bankMSB: UInt8(kAUSampler_DefaultPercussionBankMSB), gainDb: -5.0, pan: 0.05), // Percussion
]

var samplers: [AVAudioUnitSampler] = []
for spec in specs {
    let sampler = AVAudioUnitSampler()
    engine.attach(sampler)
    engine.connect(sampler, to: engine.mainMixerNode, format: format)
    do {
        try sampler.loadSoundBankInstrument(
            at: soundbankURL,
            program: spec.program,
            bankMSB: spec.bankMSB,
            bankLSB: UInt8(kAUSampler_DefaultBankLSB)
        )
    } catch {
        fputs("ERROR loading instrument program \(spec.program): \(error)\n", stderr)
        exit(1)
    }
    sampler.overallGain = spec.gainDb
    sampler.pan = spec.pan
    samplers.append(sampler)
}

let renderChunkFrames: AVAudioFrameCount = 512
do {
    try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: renderChunkFrames)
    try engine.start()
} catch {
    fputs("ERROR starting offline AVAudioEngine: \(error)\n", stderr)
    exit(1)
}

let outURL = URL(fileURLWithPath: outPath)
try? FileManager.default.createDirectory(at: outURL.deletingLastPathComponent(), withIntermediateDirectories: true)
try? FileManager.default.removeItem(at: outURL)

let wavSettings: [String: Any] = [
    AVFormatIDKey: kAudioFormatLinearPCM,
    AVSampleRateKey: sampleRate,
    AVNumberOfChannelsKey: 2,
    AVLinearPCMBitDepthKey: 16,
    AVLinearPCMIsFloatKey: false,
    AVLinearPCMIsBigEndianKey: false,
]

let outFile: AVAudioFile
do {
    outFile = try AVAudioFile(forWriting: outURL, settings: wavSettings)
} catch {
    fputs("ERROR creating WAV file \(outPath): \(error)\n", stderr)
    exit(1)
}

let buffer = AVAudioPCMBuffer(pcmFormat: engine.manualRenderingFormat, frameCapacity: renderChunkFrames)!
let totalFrames = Int64(totalDurationSec * sampleRate)
var currentFrame: Int64 = 0
var trigIdx = 0

while currentFrame < totalFrames {
    let framesToRender = AVAudioFrameCount(min(Int64(renderChunkFrames), totalFrames - currentFrame))
    let blockEnd = currentFrame + Int64(framesToRender)

    while trigIdx < triggers.count && triggers[trigIdx].sampleFrame < blockEnd {
        let tr = triggers[trigIdx]
        let s = samplers[tr.track]
        let ch: UInt8 = tr.track == 5 ? 9 : 0
        if tr.isOn {
            s.startNote(tr.note, withVelocity: tr.velocity, onChannel: ch)
        } else {
            s.stopNote(tr.note, onChannel: ch)
        }
        trigIdx += 1
    }

    let status = try engine.renderOffline(framesToRender, to: buffer)
    if status == .success {
        try outFile.write(from: buffer)
    } else if status != .insufficientDataFromInputNode {
        fputs("ERROR renderOffline status: \(status)\n", stderr)
        exit(1)
    }
    currentFrame += Int64(framesToRender)
}

engine.stop()
print("Rendered original 4-movement CoreAudio score -> \(outPath) (\(String(format: "%.1f", totalDurationSec))s @ 48kHz stereo, \(events.count) notes)")

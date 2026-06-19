import { useCallback, useEffect, useRef, useState } from 'react'
import { Platform } from 'react-native'

import {
  saveConversation,
  type ConversationLogEntry,
} from '../api/conversation'
import { createRealtimeClientSecret } from '../api/realtime'
import {
  DEFAULT_TURN_DETECTION,
  REALTIME_CALLS_URL,
  REALTIME_MODEL,
} from '../constants/ai'
import { conversationPrompt } from '../constants/prompts'
import {
  getStoredConversationOwnerIds,
  getStoredMirrorProfile,
  getStoredMirrorSessionMetadata,
} from '../storage/mirrorStorage'
import {
  flushPendingConversations,
  queuePendingConversation,
} from '../storage/conversationQueue'
import { randomId } from '../utils/id'

type WebRtcRuntime = {
  createPeerConnection: () => RTCPeerConnection
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>
  createSessionDescription: (
    description: RTCSessionDescriptionInit,
  ) => RTCSessionDescriptionInit
}

async function getWebRtcRuntime(): Promise<WebRtcRuntime> {
  if (Platform.OS === 'web') {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Browser microphone capture is not available.')
    }

    return {
      createPeerConnection: () => new RTCPeerConnection(),
      getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
      createSessionDescription: (description) => description,
    }
  }

  const nativeWebRtc = (await import('react-native-webrtc')) as unknown as {
    RTCPeerConnection: new () => unknown
    RTCSessionDescription: new (description: RTCSessionDescriptionInit) => unknown
    mediaDevices: {
      getUserMedia: (constraints: MediaStreamConstraints) => Promise<unknown>
    }
  }
  return {
    createPeerConnection: () =>
      new nativeWebRtc.RTCPeerConnection() as unknown as RTCPeerConnection,
    getUserMedia: (constraints) =>
      nativeWebRtc.mediaDevices.getUserMedia(
        constraints,
      ) as unknown as Promise<MediaStream>,
    createSessionDescription: (description) =>
      new nativeWebRtc.RTCSessionDescription(
        description,
      ) as unknown as RTCSessionDescriptionInit,
  }
}

function metricsFromSegment(rawSeconds: number, wordCount: number) {
  const vadTailSec = DEFAULT_TURN_DETECTION.silence_duration_ms / 1000
  const netSeconds = Math.max(0, rawSeconds - vadTailSec)
  const durationDisplay = `${netSeconds.toFixed(2)}s`
  const wordsPerSecond =
    netSeconds > 0 && wordCount > 0
      ? parseFloat((wordCount / netSeconds).toFixed(2))
      : null
  return { durationDisplay, wordsPerSecond }
}

function countWords(text: string): number {
  return text
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0).length
}

function secondsFromDisplay(durationDisplay: string): number {
  if (!durationDisplay || durationDisplay === 'N/A') return 0
  const seconds = parseFloat(durationDisplay)
  return Number.isFinite(seconds) ? seconds : 0
}

function round1(value: number) {
  return parseFloat(value.toFixed(1))
}

function toOffsetIsoString(date: Date) {
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const absoluteOffset = Math.abs(offsetMinutes)
  const offsetHours = Math.floor(absoluteOffset / 60)
  const offsetRemainderMinutes = absoluteOffset % 60

  function pad2(value: number) {
    return value < 10 ? `0${value}` : String(value)
  }

  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}${sign}${pad2(offsetHours)}:${pad2(
    offsetRemainderMinutes,
  )}`
}

function buildLogEntry(
  text: string,
  role: ConversationLogEntry['role'],
  duration: number,
): ConversationLogEntry {
  const sentence = text.trim()
  const words = countWords(sentence)
  const savedDuration = role === 'AI' ? 0 : duration
  const wordsPerSecond =
    savedDuration > 0 && words > 0
      ? parseFloat((words / savedDuration).toFixed(2))
      : 0

  return {
    sentence,
    role,
    words,
    duration: parseFloat(savedDuration.toFixed(2)),
    wordsPerSecond,
  }
}

export type ConversationLanguage = 'en' | 'zh'
export type ChatRole = 'system' | 'user' | 'assistant'

export type UserUtteranceMetrics = {
  wordCount: number
  durationDisplay: string
  wordsPerSecond: number | null
}

export type ChatMessage = {
  id: string
  role: ChatRole
  text: string
  streaming?: boolean
  userMetrics?: UserUtteranceMetrics
}

export type StatusKind =
  | 'idle'
  | 'listening'
  | 'processing'
  | 'speaking'
  | 'error'

type RealtimePayload = {
  type: string
  delta?: string
  transcript?: string
  text?: string
  audio_start_ms?: number
  audio_end_ms?: number
  item?: {
    created_at?: string | number
    started_at?: string | number
    type?: string
  }
  created_at?: string | number
}

function parseEventTime(value: unknown): number | null {
  if (value == null) return null
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value < 10_000_000_000) return Math.round(value * 1000)
    return Math.round(value)
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? null : parsed
  }
  return null
}

function isAssistantTranscriptDelta(type: string): boolean {
  return (
    type === 'response.output_audio_transcript.delta' ||
    type === 'response.audio_transcript.delta' ||
    type === 'response.output_text.delta'
  )
}

function isAssistantTranscriptDone(type: string): boolean {
  return (
    type === 'response.output_audio_transcript.done' ||
    type === 'response.audio_transcript.done' ||
    type === 'response.output_text.done'
  )
}

function isAssistantAudioDelta(type: string): boolean {
  return type === 'response.output_audio.delta' || type === 'response.audio.delta'
}

function isAssistantAudioDone(type: string): boolean {
  return type === 'response.output_audio.done' || type === 'response.audio.done'
}

export function useOpenAIRealtimeConversation() {
  const [language, setLanguage] = useState<ConversationLanguage>('en')
  const [statusKind, setStatusKind] = useState<StatusKind>('idle')
  const [statusText, setStatusText] = useState('Ready to start your conversation')
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [sessionActive, setSessionActive] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [userSpeaking, setUserSpeaking] = useState(false)

  const peerConnectionRef = useRef<RTCPeerConnection | null>(null)
  const dataChannelRef = useRef<RTCDataChannel | null>(null)
  const audioElementRef = useRef<HTMLAudioElement | null>(null)
  const userAudioTrackRef = useRef<MediaStreamTrack | null>(null)
  const userStreamRef = useRef<MediaStream | null>(null)

  const messageTextRef = useRef('')
  const streamingMsgIdRef = useRef<string | null>(null)
  const userSpeakingStartRef = useRef<number | null>(null)
  const aiResponseStartRef = useRef<number | null>(null)
  const utteranceAudioStartMsRef = useRef<number | null>(null)
  const utteranceAudioEndMsRef = useRef<number | null>(null)
  const sessionStartTimeRef = useRef<number | null>(null)
  const clientSessionIdRef = useRef<string | null>(null)
  const totalSpeakingDurationRef = useRef(0)
  const userMetricsRef = useRef<UserUtteranceMetrics[]>([])
  const conversationLogsRef = useRef<ConversationLogEntry[]>([])
  const aiToUserLatenciesRef = useRef<number[]>([])
  const lastAiSpeechEndedAtRef = useRef<number | null>(null)
  const assistantSpeechStartAtRef = useRef<number | null>(null)
  const assistantSpeechDurationRef = useRef<number | null>(null)
  const pendingAssistantTextRef = useRef<string | null>(null)
  const deferredAssistantFinalTextRef = useRef<string | null>(null)

  const updateStatus = useCallback((kind: StatusKind, text: string) => {
    setStatusKind(kind)
    setStatusText(text)
  }, [])

  const removeStreamingAssistant = useCallback(() => {
    const id = streamingMsgIdRef.current
    streamingMsgIdRef.current = null
    if (!id) return
    setMessages((prev) => prev.filter((message) => message.id !== id))
  }, [])

  const appendAssistantStreaming = useCallback((text: string) => {
    if (!streamingMsgIdRef.current) {
      const newId = randomId('assistant')
      streamingMsgIdRef.current = newId
      setMessages((prev) => [
        ...prev,
        { id: newId, role: 'assistant', text, streaming: true },
      ])
      return
    }

    const id = streamingMsgIdRef.current
    setMessages((prev) =>
      prev.map((message) => (message.id === id ? { ...message, text } : message)),
    )
  }, [])

  const addMessage = useCallback((role: ChatRole, text: string) => {
    setMessages((prev) => [...prev, { id: randomId(role), role, text }])
  }, [])

  const hasPendingUserUtterance = useCallback(() => {
    return userSpeakingStartRef.current != null
  }, [])

  const addUserMessage = useCallback((text: string, metrics: UserUtteranceMetrics) => {
    setMessages((prev) => [
      ...prev,
      { id: randomId('user'), role: 'user', text, userMetrics: metrics },
    ])

    userMetricsRef.current.push(metrics)
    if (metrics.durationDisplay && metrics.durationDisplay !== 'N/A') {
      const seconds = parseFloat(metrics.durationDisplay)
      if (!Number.isNaN(seconds)) {
        totalSpeakingDurationRef.current += seconds * 1000
      }
    }

    conversationLogsRef.current.push(
      buildLogEntry(text, 'Patient', secondsFromDisplay(metrics.durationDisplay)),
    )
  }, [])

  const flushAssistantLog = useCallback((fallbackDuration = 0) => {
    const text = pendingAssistantTextRef.current
    if (!text) return

    const duration = assistantSpeechDurationRef.current ?? fallbackDuration
    conversationLogsRef.current.push(buildLogEntry(text, 'AI', duration))
    pendingAssistantTextRef.current = null
    assistantSpeechDurationRef.current = null
  }, [])

  const commitAssistantMessage = useCallback(
    (text: string) => {
      removeStreamingAssistant()
      addMessage('assistant', text)
      pendingAssistantTextRef.current = text
      if (assistantSpeechDurationRef.current != null) {
        flushAssistantLog()
      }
    },
    [addMessage, flushAssistantLog, removeStreamingAssistant],
  )

  const flushDeferredAssistant = useCallback(() => {
    const final = deferredAssistantFinalTextRef.current
    if (final) {
      deferredAssistantFinalTextRef.current = null
      messageTextRef.current = ''
      commitAssistantMessage(final)
      return
    }

    const partial = messageTextRef.current.trim()
    if (partial) appendAssistantStreaming(partial)
  }, [appendAssistantStreaming, commitAssistantMessage])

  const clearMessages = useCallback(() => {
    setMessages([])
    userMetricsRef.current = []
    totalSpeakingDurationRef.current = 0
    conversationLogsRef.current = []
    aiToUserLatenciesRef.current = []
    lastAiSpeechEndedAtRef.current = null
    assistantSpeechStartAtRef.current = null
    assistantSpeechDurationRef.current = null
    pendingAssistantTextRef.current = null
    deferredAssistantFinalTextRef.current = null
  }, [])

  const handleMessage = useCallback(
    (message: RealtimePayload) => {
      if (isAssistantTranscriptDelta(message.type) && message.delta) {
        messageTextRef.current += message.delta
        if (!hasPendingUserUtterance()) {
          appendAssistantStreaming(messageTextRef.current)
        }
      } else if (isAssistantTranscriptDone(message.type)) {
        const final = (message.transcript ?? message.text ?? messageTextRef.current).trim()
        messageTextRef.current = ''
        if (final) {
          if (hasPendingUserUtterance()) {
            deferredAssistantFinalTextRef.current = final
          } else {
            commitAssistantMessage(final)
          }
        }
        updateStatus('listening', 'Listening...')
      } else if (message.type === 'input_audio_buffer.speech_started') {
        if (lastAiSpeechEndedAtRef.current) {
          aiToUserLatenciesRef.current.push(
            (Date.now() - lastAiSpeechEndedAtRef.current) / 1000,
          )
          lastAiSpeechEndedAtRef.current = null
        }
        utteranceAudioEndMsRef.current = null
        if (typeof message.audio_start_ms === 'number') {
          utteranceAudioStartMsRef.current = message.audio_start_ms
        }
        if (!userSpeakingStartRef.current) {
          userSpeakingStartRef.current = Date.now()
        }
        setUserSpeaking(true)
        aiResponseStartRef.current = null
      } else if (message.type === 'input_audio_buffer.speech_stopped') {
        if (typeof message.audio_end_ms === 'number') {
          utteranceAudioEndMsRef.current = message.audio_end_ms
        }
        setUserSpeaking(false)
      } else if (
        message.type === 'conversation.item.input_audio_transcription.started'
      ) {
        if (!userSpeakingStartRef.current) {
          userSpeakingStartRef.current = Date.now()
        }
        setUserSpeaking(true)
        aiResponseStartRef.current = null
      } else if (
        message.type === 'conversation.item.input_audio_transcription.completed'
      ) {
        const transcript = message.transcript
        if (transcript) {
          const wordCount = countWords(transcript)
          const transcriptionCompleteTime = Date.now()
          const bufStart = utteranceAudioStartMsRef.current
          const bufEnd = utteranceAudioEndMsRef.current
          utteranceAudioStartMsRef.current = null
          utteranceAudioEndMsRef.current = null

          let durationDisplay = 'N/A'
          let wordsPerSecond: number | null = null

          if (
            typeof bufStart === 'number' &&
            typeof bufEnd === 'number' &&
            bufEnd > bufStart
          ) {
            const metrics = metricsFromSegment((bufEnd - bufStart) / 1000, wordCount)
            durationDisplay = metrics.durationDisplay
            wordsPerSecond = metrics.wordsPerSecond
          } else {
            let actualStartTime = userSpeakingStartRef.current
            if (!actualStartTime && message.item) {
              actualStartTime =
                parseEventTime(message.item.created_at) ??
                parseEventTime(message.item.started_at)
            }
            if (!actualStartTime) actualStartTime = parseEventTime(message.created_at)

            if (actualStartTime) {
              const aiStart = aiResponseStartRef.current
              const endTime =
                aiStart && aiStart < transcriptionCompleteTime && aiStart > actualStartTime
                  ? aiStart
                  : transcriptionCompleteTime
              const durationMs = endTime - actualStartTime
              if (durationMs > 0) {
                const metrics = metricsFromSegment(durationMs / 1000, wordCount)
                durationDisplay = metrics.durationDisplay
                wordsPerSecond = metrics.wordsPerSecond
              }
            }
          }

          addUserMessage(transcript, {
            wordCount,
            durationDisplay,
            wordsPerSecond,
          })
          updateStatus('processing', 'AI is thinking...')
        }
        userSpeakingStartRef.current = null
        setUserSpeaking(false)
        aiResponseStartRef.current = null
        flushDeferredAssistant()
      } else if (
        message.type === 'conversation.item.input_audio_transcription.delta' ||
        message.type === 'input_audio_transcription.delta' ||
        (message.type === 'conversation.item.input_audio_transcription' && message.delta)
      ) {
        if (!userSpeakingStartRef.current) {
          userSpeakingStartRef.current = Date.now()
          aiResponseStartRef.current = null
        }
        setUserSpeaking(true)
      } else if (
        message.type === 'conversation.item.created' &&
        message.item?.type === 'input_audio_transcription'
      ) {
        if (!userSpeakingStartRef.current) {
          userSpeakingStartRef.current =
            parseEventTime(message.item.created_at) ?? Date.now()
          aiResponseStartRef.current = null
        }
        setUserSpeaking(true)
      } else if (
        message.type?.includes('input_audio') &&
        !message.type.includes('completed')
      ) {
        if (!userSpeakingStartRef.current) {
          userSpeakingStartRef.current = Date.now()
          aiResponseStartRef.current = null
        }
        setUserSpeaking(true)
      } else if (isAssistantAudioDelta(message.type)) {
        if (userSpeakingStartRef.current && !aiResponseStartRef.current) {
          aiResponseStartRef.current = Date.now()
        }
        if (!assistantSpeechStartAtRef.current) {
          assistantSpeechStartAtRef.current = Date.now()
        }
        updateStatus('speaking', 'AI is speaking...')
      } else if (isAssistantAudioDone(message.type)) {
        const endedAt = Date.now()
        const startedAt = assistantSpeechStartAtRef.current
        assistantSpeechDurationRef.current =
          startedAt && endedAt > startedAt
            ? parseFloat(((endedAt - startedAt) / 1000).toFixed(2))
            : 0
        assistantSpeechStartAtRef.current = null
        lastAiSpeechEndedAtRef.current = endedAt
        if (!hasPendingUserUtterance()) {
          flushAssistantLog()
        }
        updateStatus('listening', 'Listening...')
      }
    },
    [
      addUserMessage,
      appendAssistantStreaming,
      commitAssistantMessage,
      flushDeferredAssistant,
      flushAssistantLog,
      hasPendingUserUtterance,
      updateStatus,
    ],
  )

  const cleanupResources = useCallback(() => {
    if (dataChannelRef.current) {
      try {
        dataChannelRef.current.close()
      } catch {
        /* noop */
      }
      dataChannelRef.current = null
    }

    if (peerConnectionRef.current) {
      peerConnectionRef.current.getSenders().forEach((sender) => {
        sender.track?.stop()
      })
      peerConnectionRef.current.close()
      peerConnectionRef.current = null
    }

    if (audioElementRef.current) {
      audioElementRef.current.pause()
      audioElementRef.current.srcObject = null
      audioElementRef.current.remove()
      audioElementRef.current = null
    }

    userStreamRef.current?.getTracks().forEach((track) => track.stop())
    userStreamRef.current = null
    userAudioTrackRef.current = null

    messageTextRef.current = ''
    streamingMsgIdRef.current = null
    clientSessionIdRef.current = null
    userSpeakingStartRef.current = null
    aiResponseStartRef.current = null
    utteranceAudioStartMsRef.current = null
    utteranceAudioEndMsRef.current = null
    assistantSpeechStartAtRef.current = null
    deferredAssistantFinalTextRef.current = null

    setSessionActive(false)
    setConnecting(false)
    setUserSpeaking(false)
  }, [])

  const getConversationMetrics = useCallback(() => {
    if (pendingAssistantTextRef.current) {
      const fallbackDuration = assistantSpeechStartAtRef.current
        ? (Date.now() - assistantSpeechStartAtRef.current) / 1000
        : 0
      flushAssistantLog(fallbackDuration)
    }

    const sessionEndDate = new Date()
    const sessionEndTime = sessionEndDate.getTime()
    const sessionStartTime = sessionStartTimeRef.current
    const sessionStartDate = sessionStartTime ? new Date(sessionStartTime) : sessionEndDate
    const sessionDurationSec =
      sessionStartTime && sessionEndTime
        ? Math.max(0, Math.round((sessionEndTime - sessionStartTime) / 1000))
        : 0

    const userSpeakingMs = totalSpeakingDurationRef.current
    const userSpeechSeconds = round1(userSpeakingMs / 1000)
    const aiLogs = conversationLogsRef.current.filter((log) => log.role === 'AI')
    const userLogs = conversationLogsRef.current.filter((log) => log.role === 'Patient')
    const ariaSpeechSeconds = round1(
      aiLogs.reduce((sum, log) => sum + (Number.isFinite(log.duration) ? log.duration : 0), 0),
    )
    const userTurnCount = userLogs.length
    const aiTurnCount = aiLogs.length
    const sessionStatus: 'completed' | 'incomplete' =
      userSpeechSeconds >= 30 && userTurnCount >= 3 ? 'completed' : 'incomplete'
    const speechActivity =
      sessionDurationSec > 0 ? userSpeakingMs / 1000 / sessionDurationSec : 0

    const userMetrics = userMetricsRef.current
    const totalWords = userMetrics.reduce(
      (sum, metric) => sum + (metric.wordCount ?? 0),
      0,
    )
    const avgSpeechRate =
      userMetrics.length > 0
        ? (
            userMetrics.reduce(
              (sum, metric) => sum + (metric.wordsPerSecond ?? 0),
              0,
            ) / userMetrics.length
          ).toFixed(2)
        : '0.00'

    function pad2(value: number) {
      return value < 10 ? `0${value}` : String(value)
    }

    return {
      date: `${sessionEndDate.getFullYear()}-${pad2(
        sessionEndDate.getMonth() + 1,
      )}-${pad2(sessionEndDate.getDate())}`,
      time: `${pad2(sessionEndDate.getHours())}:${pad2(
        sessionEndDate.getMinutes(),
      )}:${pad2(sessionEndDate.getSeconds())}`,
      duration: `${sessionDurationSec}s`,
      speechActivity: `${(speechActivity * 100).toFixed(1)}%`,
      avgSpeechRate: `${avgSpeechRate} words/sec`,
      wordsSpoken: totalWords,
      databasePayload: {
        startedAt: toOffsetIsoString(sessionStartDate),
        endedAt: toOffsetIsoString(sessionEndDate),
        sessionStatus,
        totalSessionSeconds: sessionDurationSec,
        userSpeechSeconds,
        ariaSpeechSeconds,
        userTurnCount,
        aiTurnCount,
        appVersion: '0.0.1',
        networkStatus: 'online',
        technicalError: 'false',
        duration: sessionDurationSec,
        words: conversationLogsRef.current.reduce((sum, log) => sum + log.words, 0),
        exchanges: conversationLogsRef.current.length,
        avgLatency:
          aiToUserLatenciesRef.current.length > 0
            ? parseFloat(
                (
                  aiToUserLatenciesRef.current.reduce(
                    (sum, latency) => sum + latency,
                    0,
                  ) / aiToUserLatenciesRef.current.length
                ).toFixed(2),
              )
            : 0,
        logs: conversationLogsRef.current,
      },
    }
  }, [flushAssistantLog])

  const stopConversation = useCallback(async () => {
    const clientSessionId = clientSessionIdRef.current ?? undefined
    const metrics = getConversationMetrics()
    cleanupResources()
    updateStatus('idle', 'Conversation ended')

    const ownerIds = await getStoredConversationOwnerIds()
    if (ownerIds) {
      const sessionMetadata = await getStoredMirrorSessionMetadata()
      const payload = {
        clientSessionId,
        deviceId: sessionMetadata.deviceId ?? undefined,
        language: sessionMetadata.language ?? undefined,
        ...ownerIds,
        ...metrics.databasePayload,
      }

      try {
        const saveResult = await saveConversation(payload)
        if (!saveResult.success) {
          await queuePendingConversation(payload)
          updateStatus('error', 'Check-in saved locally and will sync later.')
        }
      } catch {
        await queuePendingConversation(payload)
        updateStatus('error', 'Check-in saved locally and will sync later.')
      }
    } else {
      updateStatus('error', 'Conversation ended, but no verified patient was stored.')
    }

    return metrics
  }, [cleanupResources, getConversationMetrics, updateStatus])

  const startConversation = useCallback(async () => {
    setConnecting(true)
    updateStatus('processing', 'Connecting...')
    clientSessionIdRef.current = randomId('session')
    void flushPendingConversations()

    try {
      const profile = await getStoredMirrorProfile()
      const patientName = profile.patientName ?? 'there'
      const nurseName = profile.nurseName ?? 'your nurse'
      const prompt = conversationPrompt[language] || conversationPrompt.en
      const instructions = prompt
        .replaceAll('[Patient Name]', patientName)
        .replaceAll('[Nurse name]', nurseName)
        .replaceAll('[Name]', patientName)
      const sessionConfig = {
        type: 'realtime' as const,
        model: REALTIME_MODEL,
        output_modalities: ['audio' as const],
        instructions,
        audio: {
          input: {
            transcription: { model: 'whisper-1' },
            turn_detection: DEFAULT_TURN_DETECTION,
          },
        },
      }

      const clientSecret = await createRealtimeClientSecret(sessionConfig)
      if (!clientSecret.success) {
        throw new Error(clientSecret.reason)
      }

      const webRtc = await getWebRtcRuntime()
      const pc = webRtc.createPeerConnection()
      peerConnectionRef.current = pc
      const pcWithHandlers = pc as unknown as {
        ontrack?: (event: {
          track?: { kind?: string }
          streams?: MediaStream[]
        }) => void
      }

      if (Platform.OS === 'web' && typeof document !== 'undefined') {
        const audioElement = document.createElement('audio')
        audioElement.autoplay = true
        audioElement.muted = false
        audioElement.volume = 1
        audioElement.style.display = 'none'
        document.body.appendChild(audioElement)
        audioElementRef.current = audioElement
      }

      pcWithHandlers.ontrack = (event) => {
        if (event.track?.kind === 'audio') {
          const remoteStream = event.streams?.[0]
          if (remoteStream && audioElementRef.current) {
            audioElementRef.current.srcObject = remoteStream
            void audioElementRef.current.play().catch((error: unknown) => {
              const message =
                error instanceof Error ? error.message : 'audio_play_failed'
              updateStatus('error', `Audio playback failed: ${message}`)
            })
          }
          updateStatus('speaking', 'AI is speaking...')
        }
      }

      const dc = pc.createDataChannel('oai-events', { ordered: true })
      dataChannelRef.current = dc as unknown as RTCDataChannel
      const dcWithHandlers = dc as unknown as {
        onopen?: () => void
        onmessage?: (event: { data: unknown }) => void
      }

      dcWithHandlers.onopen = () => {
        setSessionActive(true)
        updateStatus('listening', 'Listening...')
        sessionStartTimeRef.current = Date.now()
        userMetricsRef.current = []
        totalSpeakingDurationRef.current = 0

        dc.send(
          JSON.stringify({
            type: 'session.update',
            session: {
              instructions: sessionConfig.instructions,
              audio: sessionConfig.audio,
            },
          }),
        )

        if (userAudioTrackRef.current) {
          userAudioTrackRef.current.enabled = true
        }
      }

      dcWithHandlers.onmessage = (event) => {
        try {
          const parsed = JSON.parse(String(event.data)) as RealtimePayload
          handleMessage(parsed)
        } catch {
          /* ignore malformed realtime payloads */
        }
      }

      const stream = await webRtc.getUserMedia({
        audio: true,
        video: false,
      })
      userStreamRef.current = stream
      const track = stream.getAudioTracks()[0]
      userAudioTrackRef.current = track
      pc.addTrack(track, stream)
      track.enabled = true

      const offer = await pc.createOffer({})
      await pc.setLocalDescription(offer)

      const sdpResponse = await fetch(REALTIME_CALLS_URL, {
        method: 'POST',
        body: offer.sdp,
        headers: {
          Authorization: `Bearer ${clientSecret.value}`,
          'Content-Type': 'application/sdp',
        },
      })

      if (!sdpResponse.ok) {
        const errorText = await sdpResponse.text()
        throw new Error(`SDP exchange failed: ${sdpResponse.status} - ${errorText}`)
      }

      const answerSdp = await sdpResponse.text()
      await pc.setRemoteDescription(
        webRtc.createSessionDescription({ type: 'answer', sdp: answerSdp }),
      )

      clearMessages()
      addMessage('system', 'Connected. You can speak naturally.')
      setConnecting(false)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      cleanupResources()
      updateStatus('error', `Error: ${message}`)
    }
  }, [
    addMessage,
    clearMessages,
    cleanupResources,
    handleMessage,
    language,
    updateStatus,
  ])

  const toggleLanguage = useCallback(() => {
    setLanguage((current) => (current === 'en' ? 'zh' : 'en'))
  }, [])

  useEffect(() => cleanupResources, [cleanupResources])

  return {
    language,
    toggleLanguage,
    statusKind,
    statusText,
    messages,
    startConversation,
    stopConversation,
    connecting,
    sessionActive,
    userSpeaking,
  }
}

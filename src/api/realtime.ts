import { apiPost } from './client'

export type RealtimeSessionConfig = {
  type: 'realtime'
  model: string
  output_modalities?: ('audio' | 'text')[]
  instructions?: string
  audio?: {
    input?: {
      transcription?: { model: string }
      turn_detection?: {
        type: 'server_vad'
        threshold?: number
        prefix_padding_ms?: number
        silence_duration_ms?: number
      }
    }
  }
}

export type RealtimeClientSecretResponse =
  | { success: true; value: string }
  | { success: false; reason: string }

export function createRealtimeClientSecret(config: RealtimeSessionConfig) {
  return apiPost<RealtimeClientSecretResponse>('/api/realtime/client-secret', config)
}

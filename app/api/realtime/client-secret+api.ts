import type { RequestHandler } from 'expo-router/server'

declare const process: {
  env: Record<string, string | undefined>
}

type OpenAIClientSecretPayload = {
  value?: string
  client_secret?: {
    value?: string
  }
  error?: {
    message?: string
  }
}

export const POST: RequestHandler = async (request) => {
  const apiKey = process.env.OPENAI_API_KEY ?? process.env.VITE_OPENAI_API_KEY
  if (!apiKey) {
    return Response.json(
      { success: false, reason: 'missing_openai_api_key' },
      { status: 500 },
    )
  }

  const session = await request.json().catch(() => null)
  const response = await fetch(
    'https://api.openai.com/v1/realtime/client_secrets',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ session }),
    },
  )

  const payload = (await response.json()) as OpenAIClientSecretPayload
  if (!response.ok) {
    return Response.json(
      {
        success: false,
        reason: payload.error?.message ?? `OpenAI returned ${response.status}`,
      },
      { status: response.status },
    )
  }

  const value = payload.client_secret?.value ?? payload.value
  if (!value) {
    return Response.json(
      { success: false, reason: 'missing_client_secret' },
      { status: 502 },
    )
  }

  return Response.json({ success: true, value })
}

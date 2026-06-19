import type { RequestHandler } from 'expo-router/server'
import { MongoClient, ObjectId, type Document } from 'mongodb'

declare const process: {
  env: Record<string, string | undefined>
}

const DB_NAME = 'ref'
const PAIRING_COLLECTION_NAME = 'MirrorPairingSessions'
const CONFIG_COLLECTION_NAME = 'NursePatientConfig'

function serializeDocument(document: Document) {
  return JSON.parse(JSON.stringify(document)) as unknown
}

export const POST: RequestHandler = async (request) => {
  const uri = process.env.MONGODB_URI
  if (!uri) {
    return Response.json({ success: false, reason: 'missing_mongodb_uri' }, { status: 500 })
  }

  const body = (await request.json().catch(() => null)) as {
    deviceId?: string
    pairingCode?: string
  } | null
  const deviceId = body?.deviceId?.trim()
  const pairingCode = body?.pairingCode?.replace(/\D/g, '')

  if (!deviceId || !ObjectId.isValid(deviceId) || !pairingCode) {
    return Response.json({ success: false, reason: 'invalid_pairing_status_request' }, { status: 400 })
  }

  const client = new MongoClient(uri)
  await client.connect()

  try {
    const db = client.db(DB_NAME)
    const session = await db.collection(PAIRING_COLLECTION_NAME).findOne({
      deviceId,
      pairingCode,
    })

    if (!session || session.status !== 'paired') {
      return Response.json({ success: true, paired: false })
    }

    const config = await db.collection(CONFIG_COLLECTION_NAME).findOne({
      'patients.mirrorId': new ObjectId(deviceId),
    })

    if (!config) {
      return Response.json({ success: true, paired: false })
    }

    const patient = Array.isArray(config.patients)
      ? config.patients.find((candidate: { mirrorId?: ObjectId }) =>
          candidate.mirrorId?.toHexString?.() === deviceId,
        )
      : null

    return Response.json({
      success: true,
      paired: true,
      deviceId,
      authToken: session.authToken,
      language: patient?.preferredLanguage || 'english',
      timezone: patient?.timezone || session.timezone || 'Asia/Singapore',
      nursePatientConfig: serializeDocument(config),
    })
  } finally {
    await client.close()
  }
}

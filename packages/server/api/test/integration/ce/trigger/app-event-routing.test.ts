import crypto from 'node:crypto'
import { apId } from '@activepieces/core-utils'
import { FlowStatus } from '@activepieces/shared'
import { FastifyInstance } from 'fastify'
import { StatusCodes } from 'http-status-codes'
import { Mock } from 'vitest'
import * as jobQueueModule from '../../../../src/app/workers/job-queue/job-queue'
import { db } from '../../../helpers/db'
import { createMockFlow, createMockFlowVersion, mockAndSaveBasicSetup } from '../../../helpers/mocks'
import { setupTestEnvironment, teardownTestEnvironment } from '../../../helpers/test-setup'

let app: FastifyInstance | null = null
let add: Mock

beforeAll(async () => {
    app = await setupTestEnvironment()
})

afterAll(async () => {
    await teardownTestEnvironment()
})

beforeEach(() => {
    process.env.AP_APP_WEBHOOK_SECRETS = JSON.stringify({ '@activepieces/piece-slack': { webhookSecret: SLACK_SECRET } })
    const realJobQueue = jobQueueModule.jobQueue
    add = vi.fn(async () => undefined)
    vi.spyOn(jobQueueModule, 'jobQueue').mockImplementation((log) => ({ ...realJobQueue(log), add }))
})

afterEach(() => {
    delete process.env.AP_APP_WEBHOOK_SECRETS
    vi.restoreAllMocks()
})

describe('POST /v1/app-events/:pieceUrl signature verification', () => {
    it('returns 401 and queues nothing for an unsigned request', async () => {
        await saveSlackListener()

        const response = await sendSlackEvent({ signed: false })

        expect(response.statusCode).toBe(StatusCodes.UNAUTHORIZED)
        expect(add).not.toHaveBeenCalled()
    })

    it('returns 401 and queues nothing when the signature is wrong', async () => {
        await saveSlackListener()

        const response = await sendSlackEvent({ signed: true, secret: 'wrong-secret' })

        expect(response.statusCode).toBe(StatusCodes.UNAUTHORIZED)
        expect(add).not.toHaveBeenCalled()
    })

    it('returns 401 and queues nothing when no secret is configured', async () => {
        await saveSlackListener()
        process.env.AP_APP_WEBHOOK_SECRETS = '{}'

        const response = await sendSlackEvent({ signed: true })

        expect(response.statusCode).toBe(StatusCodes.UNAUTHORIZED)
        expect(add).not.toHaveBeenCalled()
    })

    it('does not answer an unsigned Slack url_verification challenge', async () => {
        const response = await sendSlackBody({ body: { type: 'url_verification', challenge: 'abc' }, signed: false })

        expect(response.statusCode).toBe(StatusCodes.UNAUTHORIZED)
    })

    it('answers a correctly signed Slack url_verification challenge', async () => {
        const response = await sendSlackBody({ body: { type: 'url_verification', challenge: 'abc' }, signed: true })

        expect(response.statusCode).toBe(StatusCodes.OK)
        expect(response.body).toBe('abc')
    })

    it('queues a job for a correctly signed Slack event', async () => {
        const flow = await saveSlackListener()

        const response = await sendSlackEvent({ signed: true })

        expect(response.statusCode).toBe(StatusCodes.OK)
        await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(1))
        expect(add.mock.calls[0][0].data.flowId).toBe(flow.id)
    })

    it('keeps accepting microsoft-teams-bot requests without a signature', async () => {
        const response = await app!.inject({
            method: 'POST',
            url: '/api/v1/app-events/microsoft-teams-bot',
            headers: { 'content-type': 'application/json' },
            payload: JSON.stringify({}),
        })

        expect(response.statusCode).toBe(StatusCodes.OK)
    })
})

async function saveSlackListener() {
    const { mockProject } = await mockAndSaveBasicSetup()
    const flow = createMockFlow({ projectId: mockProject.id, status: FlowStatus.ENABLED })
    await db.save('flow', [flow])
    const flowVersion = createMockFlowVersion({ flowId: flow.id })
    await db.save('flow_version', [flowVersion])
    await db.update('flow', flow.id, { publishedVersionId: flowVersion.id })
    const now = new Date().toISOString()
    await db.save('app_event_routing', {
        id: apId(),
        created: now,
        updated: now,
        appName: '@activepieces/piece-slack',
        event: 'message',
        identifierValue: TEAM_ID,
        projectId: mockProject.id,
        flowId: flow.id,
    })
    return flow
}

function sendSlackEvent({ signed, secret }: { signed: boolean, secret?: string }) {
    return sendSlackBody({ body: { team_id: TEAM_ID, event: { type: 'message' } }, signed, secret })
}

function sendSlackBody({ body, signed, secret = SLACK_SECRET }: { body: object, signed: boolean, secret?: string }) {
    const rawBody = JSON.stringify(body)
    const timestamp = String(Math.floor(Date.now() / 1000))
    const signature = `v0=${crypto.createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`
    return app!.inject({
        method: 'POST',
        url: '/api/v1/app-events/slack',
        headers: {
            'content-type': 'application/json',
            ...(signed ? { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature } : {}),
        },
        payload: rawBody,
    })
}

const SLACK_SECRET = 'slack-signing-secret'
const TEAM_ID = 'T123'

/* eslint-disable */

import type { SchemaDef, GetModels, FieldDef, GetModelFields, RelationFields, GetModelField } from '@zenstackhq/schema'
import {
  AnyNullClass,
  DbNullClass,
  JsonNullClass,
  type WhereInput,
  type SimplifiedPlainResult,
  type ClientContract,
} from '@zenstackhq/orm'
import { parse } from 'lossless-json'
import { Redis } from 'ioredis'
import Decimal from 'decimal.js'
import hash from 'stable-hash'
import { Buffer } from 'node:buffer'
import type {
  XReadGroupResponse,
  XAutoClaimResult,
  StreamEntry,
  DebeziumShortEventType,
  StrictOmit,
  RecordedStream,
} from './internal'
import { getAttribute, sourceValues } from './internal'
import { EventDiscriminator } from './event-discriminator'
import {
  createLiveDatabase,
  getRedisKeys,
  type CapturedTable,
  type LiveDatabase,
  type LiveRedisKeys,
} from './databases/database'

export type { CapturedTable, LiveDatabase, LiveDialect, LiveRedisKeys } from './databases/database'
export { getRedisKeys } from './databases/database'

const DEFAULT_RETENTION = 24 * 60 * 60 * 1000
const TRIM_INTERVAL = 60 * 1000
const READ_TIMEOUT = 2000
const DEFAULT_BATCH_SIZE = 5

// This has to be atomic, because a stream that comes back between a check and `DEL` would lose its
// consumer group.
const DELETE_UNUSED_STREAM = `
  if redis.call('EXISTS', KEYS[1]) == 0 then
    return 1
  end

  if #redis.call('XINFO', 'GROUPS', KEYS[1]) > 0 then
    return 0
  end

  return redis.call('DEL', KEYS[1])
`

const operationMap: Record<DebeziumShortEventType, DatabaseEventType> = {
  c: 'created',
  u: 'updated',
  d: 'deleted',
}

export type DatabaseEventType = 'created' | 'updated' | 'deleted'
export type LiveStreamConsumeOption = 'new' | 'errored' | 'all'

type IsComputedField<
  Schema extends SchemaDef,
  ModelName extends GetModels<Schema>,
  FieldName extends GetModelFields<Schema, ModelName>
> = GetModelField<Schema, ModelName, FieldName> extends {
  computed: true
} ? true : false

type FieldsToOmit<
  Schema extends SchemaDef,
  ModelName extends GetModels<Schema>
> = RelationFields<Schema, ModelName> | keyof ({
  [FieldName in GetModelFields<Schema, ModelName> as IsComputedField<Schema, ModelName, FieldName> extends true ? FieldName : never]: true
})

export type LiveStreamWhere<Schema extends SchemaDef, ModelName extends GetModels<Schema>> = Omit<WhereInput<Schema, ModelName, {}, true>, '$expr' | FieldsToOmit<Schema, ModelName>>
export type LiveStreamModelResult<Schema extends SchemaDef, ModelName extends GetModels<Schema>> = Omit<SimplifiedPlainResult<Schema, ModelName>, FieldsToOmit<Schema, ModelName>>

export type LiveStreamWhen<Schema extends SchemaDef, ModelName extends GetModels<Schema>> = {
  created?: LiveStreamWhere<Schema, ModelName>
  updated?: {
    before?: LiveStreamWhere<Schema, ModelName>
    after?: LiveStreamWhere<Schema, ModelName>
  }
  deleted?: LiveStreamWhere<Schema, ModelName>
}

export type LiveStreamOptions<Schema extends SchemaDef, ModelName extends GetModels<Schema>> = {
  model: ModelName
  redis: Redis
  client: ClientContract<Schema>
  slug: string
  clientId: string

  /**
   * Shared by the streams of a `ZenStackLive` instance. Made from `client` if it's omitted.
   */
  database?: LiveDatabase

  /**
   * Which events to read. `new` reads events that haven't been delivered, `errored` retries events
   * that were delivered but never acknowledged, and `all` does both. Defaults to `all`, which means
   * that an event can be delivered more than once, so handlers need to be idempotent.
   */
  consume?: LiveStreamConsumeOption

  /**
   * How long an event can go unacknowledged before it's retried, in milliseconds. This should be
   * longer than your handler takes, otherwise another instance will process the event as well.
   */
  timeout?: number

  /**
   * How many events are read from Redis at a time. Defaults to 5. A batch is claimed all at once, so
   * the last event in it has to be handled within `timeout` of the batch being read, otherwise it's
   * retried while it's still being handled.
   */
  batchSize?: number

  retention?: number
  when?: LiveStreamWhen<Schema, ModelName>
}

export type RecordCreatedEvent<Schema extends SchemaDef, ModelName extends GetModels<Schema>> = {
  type: 'created'
  id: string
  transactionId: string
  date: Date
  created: LiveStreamModelResult<Schema, ModelName>
}

export type RecordUpdatedEvent<Schema extends SchemaDef, ModelName extends GetModels<Schema>> = {
  type: 'updated'
  id: string
  transactionId: string
  date: Date
  updated: {
    before: LiveStreamModelResult<Schema, ModelName>
    after: LiveStreamModelResult<Schema, ModelName>
  }
}

export type RecordDeletedEvent<Schema extends SchemaDef, ModelName extends GetModels<Schema>> = {
  type: 'deleted'
  id: string
  transactionId: string
  date: Date
  deleted: LiveStreamModelResult<Schema, ModelName>
}

export type RecordEvent<Schema extends SchemaDef, ModelName extends GetModels<Schema>> =
  | RecordCreatedEvent<Schema, ModelName>
  | RecordUpdatedEvent<Schema, ModelName>
  | RecordDeletedEvent<Schema, ModelName>

export type RecordResultMap<Schema extends SchemaDef, ModelName extends GetModels<Schema>> = {
  created: RecordCreatedEvent<Schema, ModelName>
  updated: RecordUpdatedEvent<Schema, ModelName>
  deleted: RecordDeletedEvent<Schema, ModelName>
}

export type RequestedEventType<When> = {} extends When
  ? DatabaseEventType
  : keyof When & DatabaseEventType

export type ZenStackLiveOptions<Schema extends SchemaDef> = {
  client: ClientContract<Schema>

  /**
   * This client's unique ID. Used for horizontal scaling.
   */
  id?: string

  /**
   * How long events are kept in Redis, in milliseconds. Defaults to 24 hours. A stream that's offline
   * for longer misses what it didn't read, and events waiting to be retried are dropped. Events are
   * shared by every stream on a model, so the shortest value in use is the one that takes effect.
   */
  retention?: number

  redis: {
    url: string
  }
}

export type LivePruneOptions = {
  /**
   * How long a stream has to be gone before it's removed, in milliseconds. This can't be shorter than
   * `retention`, because a stream that comes back after being removed starts from new events, and
   * loses what Redis was still keeping for it. A stream's own `retention` is respected if it's longer.
   */
  olderThan: number

  /**
   * Reports what would be removed without changing anything. Defaults to `false`.
   */
  dryRun?: boolean
}

export type PrunedStream = {
  /**
   * Missing for streams last run by a version of LIVE that didn't record them.
   */
  slug?: string
  model?: string
  redisStream: string
  consumerGroup: string
  lastSeenAt: Date | null
}

export type PrunedConsumer = {
  name: string
  redisStream: string
  consumerGroup: string
  lastSeenAt: Date
}

export type PrunedTable = {
  /**
   * Missing if the Redis stream is left over from a table that's no longer published.
   */
  table?: { schema: string; name: string }
  redisStream: string

  /**
   * LIVE doesn't know what this was before the table had a stream, so it's left for you to restore.
   */
  replicaIdentityFull: boolean
}

export type LivePruneReport = {
  dryRun: boolean

  /**
   * Streams that were removed.
   */
  streams: PrunedStream[]

  /**
   * Consumers that were removed from streams that are still in use.
   */
  consumers: PrunedConsumer[]

  /**
   * Tables that were dropped from the publication, along with their events.
   */
  tables: PrunedTable[]

  /**
   * Streams that were kept, because nothing shows when they were last used.
   */
  unknownStreams: PrunedStream[]

  /**
   * Tables with no streams left that were kept, because a publication that's `FOR ALL TABLES` can't
   * drop individual tables. Their events are removed once they're older than `retention`.
   */
  allTables: PrunedTable[]
}

type ConsumerGroupInfo = {
  name: string
  consumers: { name: string; pending: number; idle: number }[]
}

export class LiveStream<
  Schema extends SchemaDef,
  ModelName extends GetModels<Schema>,
  EventType extends DatabaseEventType = DatabaseEventType,
> implements AsyncIterable<RecordResultMap<Schema, ModelName>[EventType]> {
  private readonly options: LiveStreamOptions<Schema, ModelName>
  private readonly database: LiveDatabase
  private readonly redisKeys: LiveRedisKeys
  private readonly modelName: ModelName
  private readonly tableName: string
  private readonly consumerName: string

  // These depend on the database's name on MySQL, so they're only known once `resolveNames` has run.
  private databaseSchema!: string
  private streamName!: string
  private consumerGroupName!: string
  private namesResolved?: Promise<void>
  private readonly discriminator: EventDiscriminator<Schema, ModelName>
  private readonly timeout: number
  private readonly batchSize: number
  private readonly retention: number
  private readonly mappedFields: [fieldName: string, column: string][]
  private readonly enumNames: Map<string, Map<string, string>>
  private trimmedAt = 0

  readonly id: string

  constructor(options: LiveStreamOptions<Schema, ModelName>) {
    const hashed = hash({
      id: options.slug,
      model: options.model,
      created: hashableFilter(options.when?.created),
      updated: hashableFilter(options.when?.updated),
      deleted: hashableFilter(options.when?.deleted),
    })

    this.options = options
    this.timeout = options.timeout ?? 30000
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE

    if (!Number.isInteger(this.batchSize) || this.batchSize < 1) {
      throw new Error(`batchSize (${this.batchSize}) must be a positive integer`)
    }

    this.retention = options.retention ?? DEFAULT_RETENTION
    this.modelName = options.model
    this.database = options.database ?? createLiveDatabase(options.client)
    this.redisKeys = getRedisKeys(this.database.dialect)
    this.tableName = getTableName(options.client.$schema, options.model)
    this.consumerName = `zenstack.${options.clientId}`
    this.mappedFields = getMappedFields(options.client.$schema, options.model)
    this.enumNames = getEnumNames(options.client.$schema)
    this.discriminator = new EventDiscriminator(options)
    this.id = hashed

    // Create the consumer group now, otherwise events written before iteration starts are skipped.
    // Failures are ignored here because they resurface when iteration calls `prepare` again.
    this.prepare().catch(() => {})
  }

  // The order matters to `prune`, which reads records before consumer groups, and drops tables with
  // no consumer groups. So a group has to exist before its record, and before the table is checked.
  private async prepare() {
    await this.resolveNames()
    await this.makeConsumerGroup()
    await this.recordStream()
    await this.captureTable()
  }

  private async resolveNames() {
    this.namesResolved ??= (async () => {
      this.databaseSchema = await this.database.getSchemaName(this.modelName)
      this.streamName = getRedisStream(this.redisKeys, {
        schemaName: this.databaseSchema,
        tableName: this.tableName,
      })
      this.consumerGroupName = `${this.streamName}.${this.id}`
    })().catch(error => {
      this.namesResolved = undefined
      throw error
    })

    await this.namesResolved
  }

  private async recordStream() {
    const recorded: RecordedStream = {
      slug: this.options.slug,
      model: this.modelName,
      redisStream: this.streamName,
      retention: this.retention,
      preparedAt: Date.now(),
    }

    await this.options.redis.hset(
      this.redisKeys.recordedStreams,
      this.consumerGroupName,
      JSON.stringify(recorded),
    )
  }

  private async captureTable() {
    await this.database.captureTable(this.databaseSchema, this.tableName)
  }

  private async makeConsumerGroup() {
    try {
      await this.options.redis.xgroup(
        'CREATE',
        this.streamName,
        this.consumerGroupName,
        '$',
        'MKSTREAM',
      )
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes('BUSYGROUP Consumer Group name already exists')
      ) {
        return
      }

      throw error
    }
  }

  // Every stream on a model reads the same entries, so acknowledging one has to leave it in place
  // for the streams that haven't read it yet. `trimEvents` is what removes entries.
  private async acknowledgeEvents(eventIds: string[]) {
    if (eventIds.length > 0) {
      await this.options.redis.xack(this.streamName, this.consumerGroupName, ...eventIds)
    }
  }

  private async trimEvents() {
    if (Date.now() - this.trimmedAt < TRIM_INTERVAL) {
      return
    }

    this.trimmedAt = Date.now()

    const oldestId = `${this.trimmedAt - this.retention}-0`

    // Nothing can be retried once it's gone, so what's still pending has to be dropped first.
    const expired = (await this.options.redis.xpending(
      this.streamName,
      this.consumerGroupName,
      '-',
      `(${oldestId}`,
      1000,
    )) as [string, ...unknown[]][]

    await this.acknowledgeEvents(expired.map(([eventId]) => eventId))
    await this.options.redis.xtrim(this.streamName, 'MINID', oldestId)
  }

  private parseJson<T>(json: string) {
    return parse(json, undefined, {
      parseNumber: value => {
        return value
      },
    }) as T
  }

  private async sleep(ms: number) {
    await new Promise(resolve => setTimeout(resolve, ms))
  }

  async *[Symbol.asyncIterator](): AsyncIterator<RecordResultMap<Schema, ModelName>[EventType]> {
    await this.prepare()

    const consume = this.options.consume ?? 'all'

    while (this.options.redis.status === 'ready') {
      await this.trimEvents()

      let events: RecordEvent<Schema, ModelName>[]

      switch (consume) {
        case 'new':
          events = await this.getNewEvents()
          break
        case 'errored':
          events = await this.getErroredEvents()
          break
        case 'all': {
          events = await this.getErroredEvents()

          if (events.length === 0) {
            events = await this.getNewEvents()
          }

          break
        }
      }

      if (events.length === 0) {
        await this.sleep(1000)
      }

      for (const event of events) {
        if (!this.discriminator.eventMatchesWhere(event)) {
          await this.acknowledgeEvents([event.id])
          continue
        }

        yield event as RecordResultMap<Schema, ModelName>[EventType]

        await this.acknowledgeEvents([event.id])
      }
    }
  }

  // Every column is read before any field is written, because a field can be mapped to a column with
  // the name of another field, or of a column that isn't in the schema.
  private renameColumns(payload: any) {
    const values = this.mappedFields.map(([fieldName, column]) => {
      const value = payload[column]

      delete payload[column]

      return [fieldName, value]
    })

    Object.assign(payload, Object.fromEntries(values))
  }

  private hydratePayload(payload: any) {
    const sources: Record<string, unknown> = {}

    Object.defineProperty(payload, sourceValues, { value: sources })

    this.renameColumns(payload)

    for (const [fieldName, field] of Object.entries(
      this.options.client.$schema.models[this.modelName]!.fields,
    )) {
      if (field.relation) {
        continue
      }

      if ([null, undefined, NaN].includes(payload[fieldName])) {
        payload[fieldName] = null
      }

      // ZenStack reads NULL arrays as empty.
      if (field.array && payload[fieldName] === null) {
        sources[fieldName] = undefined
        payload[fieldName] = []
        continue
      }

      if (payload[fieldName] !== null) {
        const typeDef = this.options.client.$schema.typeDefs?.[field.type]

        if (typeDef && !typeDef.base) {
          sources[fieldName] = JSON.parse(payload[fieldName])
          payload[fieldName] = this.hydrateJson(field, JSON.parse(payload[fieldName]))
          continue
        }

        switch (typeDef?.base ?? field.type) {
          case 'BigInt':
            payload[fieldName] = field.array
              ? (payload[fieldName] as string[]).map(value => BigInt(value))
              : BigInt(payload[fieldName])
            break
          case 'Int':
            payload[fieldName] = field.array
              ? (payload[fieldName] as string[]).map(value => Number(value))
              : Number(payload[fieldName])
            break
          case 'Decimal':
            payload[fieldName] = field.array
              ? (payload[fieldName] as string[]).map(value => debeziumDecimal(value))
              : debeziumDecimal(payload[fieldName])
            break
          case 'DateTime':
            payload[fieldName] = field.array
              ? (payload[fieldName] as string[]).map(value => debeziumDate(value))
              : debeziumDate(payload[fieldName])
            break
          // MySQL stores booleans as `TINYINT(1)`, which Debezium sends as a number.
          case 'Boolean':
            payload[fieldName] = field.array
              ? (payload[fieldName] as unknown[]).map(value => debeziumBoolean(value))
              : debeziumBoolean(payload[fieldName])
            break
          case 'Float':
            payload[fieldName] = field.array
              ? (payload[fieldName] as string[]).map(value => parseFloat(value))
              : parseFloat(payload[fieldName])
            break
          case 'Json':
            payload[fieldName] = field.array
              ? (payload[fieldName] as string[]).map(value => JSON.parse(value))
              : JSON.parse(payload[fieldName])

            if (!field.array) {
              sources[fieldName] = payload[fieldName]
            }

            break
          case 'Bytes':
            payload[fieldName] = field.array
              ? (payload[fieldName] as string[]).map(value => debeziumBytes(value))
              : debeziumBytes(payload[fieldName])
            break
          default: {
            const names = this.enumNames.get(field.type)

            if (names) {
              payload[fieldName] = field.array
                ? (payload[fieldName] as string[]).map(value => names.get(value) ?? value)
                : (names.get(payload[fieldName]) ?? payload[fieldName])
            }
          }
        }
      }
    }
  }

  // Debezium doesn't encode the contents of a JSON column, but nothing guarantees they match the
  // custom type either, and a malformed value shouldn't take down the stream.
  private hydrateJson(field: FieldDef, value: any): unknown {
    if (value === null || value === undefined) {
      return value
    }

    if (field.array) {
      return Array.isArray(value)
        ? value.map(item => this.hydrateJson({ ...field, array: false }, item))
        : value
    }

    const typeDef = this.options.client.$schema.typeDefs?.[field.type]

    if (typeDef && !typeDef.base) {
      if (typeof value === 'object') {
        for (const [name, nestedField] of Object.entries(typeDef.fields)) {
          if (name in value) {
            value[name] = this.hydrateJson(nestedField, value[name])
          }
        }
      }

      return value
    }

    try {
      switch (typeDef?.base ?? field.type) {
        case 'BigInt':
          return BigInt(value)
        case 'Decimal':
          return new Decimal(value)
        case 'DateTime':
          return new Date(value)
        default:
          return value
      }
    } catch {
      return value
    }
  }

  private async parseStreamEntries(
    entries: StreamEntry[],
  ): Promise<RecordEvent<Schema, ModelName>[]> {
    const events: RecordEvent<Schema, ModelName>[] = []
    const skippedIds: string[] = []

    for (const [eventId, fields] of entries) {
      const [, eventJson] = fields

      if (eventJson === 'default') {
        skippedIds.push(eventId)
        continue
      }

      let event = this.parseJson<any>(eventJson)

      if (!event) {
        skippedIds.push(eventId)
        continue
      }

      const operation = operationMap[event.op as DebeziumShortEventType]

      if (operation === 'created') {
        this.hydratePayload(event.after)

        events.push({
          type: 'created',
          id: eventId,
          transactionId: this.database.getTransactionId(event.source),
          date: new Date(Number(event.ts_ms)),
          created: event.after,
        })
      } else if (operation === 'updated') {
        this.hydratePayload(event.before)
        this.hydratePayload(event.after)

        events.push({
          type: 'updated',
          id: eventId,
          transactionId: this.database.getTransactionId(event.source),
          date: new Date(Number(event.ts_ms)),
          updated: {
            before: event.before,
            after: event.after,
          },
        })
      } else {
        this.hydratePayload(event.before)

        events.push({
          type: 'deleted',
          id: eventId,
          transactionId: this.database.getTransactionId(event.source),
          date: new Date(Number(event.ts_ms)),
          deleted: event.before,
        })
      }
    }

    await this.acknowledgeEvents(skippedIds)

    return events
  }

  // This can't block indefinitely, otherwise a stream on a quiet table would stop trimming, hold up
  // the streams sharing its connection, and look abandoned to `prune`.
  private async getNewEvents(): Promise<RecordEvent<Schema, ModelName>[]> {
    const xReadGroupResponse = (await this.options.redis.xreadgroup(
      'GROUP',
      this.consumerGroupName,
      this.consumerName,
      'COUNT',
      this.batchSize,
      'BLOCK',
      READ_TIMEOUT,
      'STREAMS',
      this.streamName,
      '>',
    )) as XReadGroupResponse | null

    if (!xReadGroupResponse) return []

    const entries: StreamEntry[] = []

    for (const [, streamEntries] of xReadGroupResponse) {
      entries.push(...streamEntries)
    }

    return this.parseStreamEntries(entries)
  }

  private async getErroredEvents(): Promise<RecordEvent<Schema, ModelName>[]> {
    const result = (await this.options.redis.xautoclaim(
      this.streamName,
      this.consumerGroupName,
      this.consumerName,
      this.timeout,
      '0-0',
      'COUNT',
      this.batchSize,
    )) as unknown as XAutoClaimResult

    if (!result?.[1]?.length) return []

    // Redis 6 returns null for an entry that's pending but has since been trimmed.
    const entries = (result[1] as unknown as (StreamEntry | null)[]).filter(entry => entry !== null)

    return this.parseStreamEntries(entries)
  }
}

export class ZenStackLive<Schema extends SchemaDef> {
  private readonly options: ZenStackLiveOptions<Schema>
  private readonly database: LiveDatabase
  private readonly redisKeys: LiveRedisKeys
  private readonly redis: Redis

  // Streams block on `redis`, which would hold up everything else sent over it.
  private readonly maintenanceRedis: Redis
  private readonly trimTimer: NodeJS.Timeout
  private trimming = false

  constructor(options: ZenStackLiveOptions<Schema>) {
    this.options = options
    this.database = createLiveDatabase(options.client)
    this.redisKeys = getRedisKeys(this.database.dialect)
    this.redis = new Redis(options.redis.url)
    this.maintenanceRedis = new Redis(options.redis.url, { lazyConnect: true })
    this.trimTimer = setInterval(() => void this.runTrim(), TRIM_INTERVAL)
    this.trimTimer.unref()
  }

  stream<
    ModelName extends GetModels<Schema>,
    When extends LiveStreamWhen<Schema, ModelName>,
  >(streamOptions: {
    model: ModelName
    slug: string

    /**
     * Which events to read. `new` reads events that haven't been delivered, `errored` retries events
     * that were delivered but never acknowledged, and `all` does both. Defaults to `all`, which means
     * that an event can be delivered more than once, so handlers need to be idempotent.
     */
    consume?: LiveStreamConsumeOption

    /**
     * How long an event can go unacknowledged before it's retried, in milliseconds. This should be
     * longer than your handler takes, otherwise another instance will process the event as well.
     */
    timeout?: number

    /**
     * How many events are read from Redis at a time. Defaults to 5. A batch is claimed all at once,
     * so the last event in it has to be handled within `timeout` of the batch being read, otherwise
     * it's retried while it's still being handled.
     */
    batchSize?: number

    /**
     * The events to listen for. All events are listened for if this is omitted or empty.
     */
    when?: When
  }) {
    return new LiveStream<Schema, ModelName, RequestedEventType<When>>({
      ...streamOptions,
      redis: this.redis,
      clientId: this.options.id ?? 'zenstack',
      retention: this.options.retention,
      client: this.options.client,
      database: this.database,
    })
  }

  /**
   * Removes what's left behind by streams that are gone. A stream that's offline looks the same as one
   * that's been deleted, so this goes by how long it's been gone. Run it with `dryRun` first.
   */
  async prune({ olderThan, dryRun = false }: LivePruneOptions): Promise<LivePruneReport> {
    const retention = this.options.retention ?? DEFAULT_RETENTION

    if (olderThan < retention) {
      throw new Error(`olderThan (${olderThan}) can't be shorter than retention (${retention})`)
    }

    const report: LivePruneReport = {
      dryRun,
      streams: [],
      consumers: [],
      tables: [],
      unknownStreams: [],
      allTables: [],
    }

    const redis = this.maintenanceRedis
    const now = Date.now()

    // Streams record themselves after creating their consumer group, so reading this first means that
    // a record without a group below really is left over.
    const recordedStreams = await this.getRecordedStreams()
    const orphanedRecords = new Set(recordedStreams.keys())
    const publishedTables = new Map(
      (await this.database.getCapturedTables()).map(table => [
        getRedisStream(this.redisKeys, table),
        table,
      ]),
    )

    for (const redisStream of new Set([...publishedTables.keys(), ...(await this.scanStreams())])) {
      let groupsLeft = 0

      for (const group of await this.getConsumerGroups(redisStream)) {
        const recorded = recordedStreams.get(group.name)
        const threshold = Math.max(olderThan, recorded?.retention ?? 0)
        const lastSeen = getLastSeen(group, recorded, now)
        const stream: PrunedStream = {
          slug: recorded?.slug,
          model: recorded?.model,
          redisStream,
          consumerGroup: group.name,
          lastSeenAt: lastSeen === null ? null : new Date(lastSeen),
        }

        orphanedRecords.delete(group.name)

        if (lastSeen === null) {
          report.unknownStreams.push(stream)
          groupsLeft++
          continue
        }

        if (now - lastSeen >= threshold) {
          report.streams.push(stream)

          if (!dryRun) {
            await redis.xgroup('DESTROY', redisStream, group.name)
            await redis.hdel(this.redisKeys.recordedStreams, group.name)
          }

          continue
        }

        groupsLeft++

        for (const consumer of group.consumers) {
          if (consumer.pending === 0 && consumer.idle >= threshold) {
            report.consumers.push({
              name: consumer.name,
              redisStream,
              consumerGroup: group.name,
              lastSeenAt: new Date(now - consumer.idle),
            })

            if (!dryRun) {
              await redis.xgroup('DELCONSUMER', redisStream, group.name, consumer.name)
            }
          }
        }
      }

      if (groupsLeft > 0) {
        continue
      }

      const published = publishedTables.get(redisStream)
      const table: PrunedTable = {
        table: published && { schema: published.schemaName, name: published.tableName },
        redisStream,
        replicaIdentityFull: published?.replicaIdentityFull ?? false,
      }

      if (published?.allTables) {
        report.allTables.push(table)
      } else if (dryRun || (await this.removeTable(redisStream, published))) {
        report.tables.push(table)
      }
    }

    if (!dryRun && orphanedRecords.size > 0) {
      await redis.hdel(this.redisKeys.recordedStreams, ...orphanedRecords)
    }

    return report
  }

  // Releasing the table comes first, otherwise Debezium could recreate the Redis stream. A stream that
  // comes back at any point here either finds its table unpublished and adds it again, or has a
  // consumer group by the time `DELETE_UNUSED_STREAM` runs, which is why the table is restored.
  private async removeTable(redisStream: string, published: CapturedTable | undefined) {
    if ((await this.getConsumerGroups(redisStream)).length > 0) {
      return false
    }

    if (published) {
      await this.database.releaseTable(published)
    }

    const deleted = await this.maintenanceRedis.eval(DELETE_UNUSED_STREAM, 1, redisStream)

    if (deleted === 0 && published) {
      await this.database.restoreTable(published)
    }

    return deleted !== 0
  }

  private async runTrim() {
    if (this.trimming) {
      return
    }

    this.trimming = true

    try {
      await this.trimTables()
    } catch (error) {
      console.warn('[zenstack-live] Failed to trim events, trying again in a minute.', error)
    } finally {
      this.trimming = false
    }
  }

  // Streams only trim while they're running, and Debezium keeps writing to a table after its last
  // stream is gone. This covers every published table, even those that never had a stream. Using the
  // longest retention recorded for a table means that streams in use never lose anything to this, so
  // it doesn't matter whether a table's streams are running.
  private async trimTables() {
    const [tables, recordedStreams] = await Promise.all([
      this.database.getCapturedTables(),
      this.getRecordedStreams(),
    ])

    const retentions = new Map<string, number>()

    for (const { redisStream, retention } of recordedStreams.values()) {
      retentions.set(redisStream, Math.max(retention, retentions.get(redisStream) ?? 0))
    }

    const now = Date.now()
    const pipeline = this.maintenanceRedis.pipeline()

    for (const table of tables) {
      const redisStream = getRedisStream(this.redisKeys, table)
      const retention = retentions.get(redisStream) ?? this.options.retention ?? DEFAULT_RETENTION

      pipeline.xtrim(redisStream, 'MINID', `${now - retention}-0`)
    }

    await pipeline.exec()
  }

  private async getRecordedStreams() {
    const recorded = await this.maintenanceRedis.hgetall(this.redisKeys.recordedStreams)

    return new Map(
      Object.entries(recorded).map(([consumerGroup, json]) => [
        consumerGroup,
        JSON.parse(json) as RecordedStream,
      ]),
    )
  }

  private async scanStreams() {
    const redisStreams: string[] = []
    let cursor = '0'

    do {
      const [nextCursor, keys] = await this.maintenanceRedis.scan(
        cursor,
        'MATCH',
        `${this.redisKeys.streamPrefix}*`,
        'COUNT',
        1000,
        'TYPE',
        'stream',
      )

      cursor = nextCursor
      redisStreams.push(...keys)
    } while (cursor !== '0')

    return redisStreams
  }

  private async getConsumerGroups(redisStream: string): Promise<ConsumerGroupInfo[]> {
    const redis = this.maintenanceRedis
    let groups: unknown[][]

    try {
      groups = (await redis.xinfo('GROUPS', redisStream)) as unknown[][]
    } catch (error) {
      if (error instanceof Error && error.message.includes('no such key')) {
        return []
      }

      throw error
    }

    return await Promise.all(
      groups.map(async group => {
        const name = String(fromReplyPairs(group)['name'])
        const consumers = (await redis.xinfo('CONSUMERS', redisStream, name)) as unknown[][]

        return {
          name,
          consumers: consumers.map(consumer => {
            const fields = fromReplyPairs(consumer)

            return {
              name: String(fields['name']),
              pending: Number(fields['pending']),
              idle: Number(fields['idle']),
            }
          }),
        }
      }),
    )
  }

  disconnect() {
    clearInterval(this.trimTimer)
    this.maintenanceRedis.disconnect()
    this.redis.disconnect()
  }
}

// Structural because inferring `Schema` and `ModelName` from an event exceeds the compiler's
// stack depth (TS2321) when comparing `SimplifiedPlainResult`.
export type BeforeAfterEvent =
  | { type: 'created'; created: unknown }
  | { type: 'updated'; updated: { before: unknown; after: unknown } }
  | { type: 'deleted'; deleted: unknown }

export type BeforeAfterResult<Event extends BeforeAfterEvent> = Event extends {
  type: 'created'
  created: infer Row
}
  ? { before: null; after: Row }
  : Event extends { type: 'updated'; updated: infer Updated }
    ? Updated
    : Event extends { type: 'deleted'; deleted: infer Row }
      ? { before: Row; after: null }
      : never

export function beforeAfter<Event extends BeforeAfterEvent>(event: Event): BeforeAfterResult<Event>
export function beforeAfter(event: BeforeAfterEvent) {
  if (event.type === 'created') {
    return {
      before: null,
      after: event.created,
    }
  } else if (event.type === 'updated') {
    return {
      before: event.updated.before,
      after: event.updated.after,
    }
  }

  return {
    before: event.deleted,
    after: null,
  }
}

export function changes<Row>(event: {
  type: 'updated'
  updated: { before: Row; after: Row }
}): Partial<Row> {
  const before = event.updated.before as Record<string, unknown>
  const after = event.updated.after as Record<string, unknown>
  const changed: Record<string, unknown> = {}

  for (const [fieldName, value] of Object.entries(after)) {
    if (!isEqualValue(before[fieldName], value)) {
      changed[fieldName] = value
    }
  }

  return changed as Partial<Row>
}

// Covers what hydration produces: primitives, `Decimal`, `Date`, bytes, arrays, and JSON objects.
function isEqualValue(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true
  }

  if (typeof a === 'number' && typeof b === 'number') {
    return Number.isNaN(a) && Number.isNaN(b)
  }

  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return false
  }

  if (Decimal.isDecimal(a) || Decimal.isDecimal(b)) {
    return (
      Decimal.isDecimal(a) &&
      Decimal.isDecimal(b) &&
      (a.equals(b) || (a.isNaN() && b.isNaN()))
    )
  }

  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime())
  }

  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    return (
      a instanceof Uint8Array && b instanceof Uint8Array && Buffer.from(a).equals(Buffer.from(b))
    )
  }

  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => isEqualValue(item, b[index]))
    )
  }

  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)

  return (
    aKeys.length === bKeys.length &&
    aKeys.every(
      key =>
        Object.hasOwn(b, key) &&
        isEqualValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
    )
  )
}

function getRedisStream(
  { streamPrefix }: LiveRedisKeys,
  { schemaName, tableName }: Pick<CapturedTable, 'schemaName' | 'tableName'>,
) {
  return `${streamPrefix}${schemaName}.${tableName}`
}

// `idle` covers empty reads and claims as well, so it stays low for a stream on a quiet table. A group
// has no consumers until its first read, which is what `preparedAt` is for.
function getLastSeen(group: ConsumerGroupInfo, recorded: RecordedStream | undefined, now: number) {
  const seen = group.consumers.map(({ idle }) => now - idle)

  if (recorded) {
    seen.push(recorded.preparedAt)
  }

  return seen.length > 0 ? Math.max(...seen) : null
}

function fromReplyPairs(reply: unknown[]) {
  const fields: Record<string, unknown> = {}

  for (let i = 0; i < reply.length; i += 2) {
    fields[String(reply[i])] = reply[i + 1]
  }

  return fields
}

// This follows how ZenStack resolves a model, because Debezium names streams after the real table.
function getTableName(schema: SchemaDef, model: string) {
  return getAttribute(schema.models[model]!, '@@map', 'name') ?? model
}

// Debezium keys events by column, and sends enums as they're stored, where ZenStack's `@map` applies.
function getMappedFields(schema: SchemaDef, model: string) {
  const mappedFields: [fieldName: string, column: string][] = []

  for (const [fieldName, field] of Object.entries(schema.models[model]!.fields)) {
    const column = getAttribute(field, '@map', 'name')

    if (column !== undefined && column !== fieldName && !field.relation) {
      mappedFields.push([fieldName, column])
    }
  }

  return mappedFields
}

function getEnumNames(schema: SchemaDef) {
  const enumNames = new Map<string, Map<string, string>>()

  for (const [enumName, { fields = {} }] of Object.entries(schema.enums ?? {})) {
    const names = new Map<string, string>()

    for (const [name, field] of Object.entries(fields)) {
      const value = getAttribute(field, '@map', 'name')

      if (value !== undefined) {
        names.set(value, name)
      }
    }

    enumNames.set(enumName, names)
  }

  return enumNames
}

// `stable-hash` tells objects apart with a counter unless they're plain, and that differs between
// processes, so instances of the same stream would end up in different consumer groups.
function hashableFilter(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(item => hashableFilter(item))
  }

  if (Decimal.isDecimal(value)) {
    return `Decimal(${value.toString()})`
  }

  if (value instanceof Uint8Array) {
    return `Bytes(${Buffer.from(value).toString('hex')})`
  }

  if (
    value instanceof DbNullClass ||
    value instanceof JsonNullClass ||
    value instanceof AnyNullClass
  ) {
    return value.constructor.name
  }

  if (typeof value === 'object' && value !== null && value.constructor === Object) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, hashableFilter(item)]),
    )
  }

  return value
}

function debeziumDecimal(value: string) {
  switch (value) {
    case 'NAN':
      return new Decimal(NaN)
    case 'POSITIVE_INFINITY':
      return new Decimal(Infinity)
    case 'NEGATIVE_INFINITY':
      return new Decimal(-Infinity)
    default:
      return new Decimal(value)
  }
}

// `TIME` columns have no date, and ZenStack places them on the epoch.
function debeziumDate(value: string) {
  return new Date(/^\d{2}:/.test(value) ? `1970-01-01T${value}` : value)
}

function debeziumBoolean(value: unknown) {
  return typeof value === 'boolean' ? value : Number(value) !== 0
}

function debeziumBytes(value: string) {
  return Uint8Array.from(Buffer.from(value, 'base64'))
}

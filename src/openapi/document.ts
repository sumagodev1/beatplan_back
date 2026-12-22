import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, type OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { z } from 'zod';
import '../contracts/index.js';

/** Builds the OpenAPI document; component schemas are generated from the Zod contracts (single source of truth). */
export function buildOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Sumago Beatplan API')
    .setDescription(
      'Standard envelopes — success: {success:true,data,meta:{requestId,timestamp}[,pagination]}; ' +
        'error: {success:false,error:{code,message,details,retryable},meta:{requestId}}. ' +
        'Mobile headers: X-App-Platform, X-App-Version, X-App-Build, X-Organization-Code, X-Device-Id. ' +
        'Idempotency-Key honoured on create/submit/sync routes.',
    )
    .setVersion('1.0.0')
    .addBearerAuth()
    .build();
  const doc = SwaggerModule.createDocument(app, config);
  const generated = z.toJSONSchema(z.globalRegistry, {
    target: 'openapi-3.0',
    io: 'input',
    unrepresentable: 'any',
    uri: (id) => `#/components/schemas/${id}`,
  }) as { schemas: Record<string, Record<string, unknown>> };
  const schemas: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(generated.schemas)) {
    const { $schema: _s, $id: _i, id: _id, ...rest } = schema;
    schemas[name] = rest;
  }
  // The runtime envelope validates only operationId so each bad operation still gets its own REJECTED result;
  // the documented contract is the full operation shape.
  // Only `operations.items` is replaced; every other field (deviceTime, …) comes from the Zod schema so the two
  // cannot drift.
  const push = schemas.SyncPushRequest as { properties: Record<string, Record<string, unknown>> };
  push.properties.operations = { ...push.properties.operations, items: { $ref: '#/components/schemas/SyncOperation' } };
  doc.components = { ...doc.components, schemas: { ...(doc.components?.schemas ?? {}), ...schemas } as never };
  return doc;
}

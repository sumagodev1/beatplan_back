import 'reflect-metadata';
import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module.js';
import { API_PREFIX, configureApp } from './app.factory.js';
import { logger } from './common/logging/logger.js';
import { PinoNestLogger } from './common/logging/nest-logger.js';
import { buildOpenApiDocument } from './openapi/document.js';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: new PinoNestLogger(),
    bodyParser: false,
  });
  const config = configureApp(app);
  if (config.SWAGGER_ENABLED) {
    SwaggerModule.setup(`${API_PREFIX}/docs`, app, () => buildOpenApiDocument(app));
  }
  await app.listen(config.PORT);
  logger.info({ port: config.PORT, env: config.NODE_ENV }, 'Beatplan API listening');
}
await bootstrap();

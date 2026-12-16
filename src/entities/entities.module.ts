import { Global, Module } from '@nestjs/common';
import { FormRuntimeService } from '../forms-runtime/form-runtime.service.js';
import { SchemaPatternAudit } from '../forms-runtime/schema-pattern-audit.js';
import { CustomFieldsService } from './custom-fields.service.js';
import { CustomFieldsController, EntityRecordsController, EntityStudioController } from './entities.controller.js';
import { EntityRecordsService } from './entity-records.service.js';
import { EntityStudioService } from './entity-studio.service.js';

/** Entity Engine + studio, custom fields, shared form runtime (Phase 6 §2). */
@Global()
@Module({
  controllers: [EntityStudioController, EntityRecordsController, CustomFieldsController],
  providers: [FormRuntimeService, SchemaPatternAudit, EntityStudioService, EntityRecordsService, CustomFieldsService],
  exports: [FormRuntimeService, SchemaPatternAudit, EntityStudioService, EntityRecordsService, CustomFieldsService],
})
export class EntitiesModule {}

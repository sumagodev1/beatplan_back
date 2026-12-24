import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  DeliveryQuery,
  MePreferencesUpdate,
  NotificationChannelUpdate,
  NotificationEventUpdate,
  NotificationListQuery,
  NotificationPreferencesUpdate,
  NotificationReadRequest,
  NotificationTemplatePreviewRequest,
  NotificationTemplateQuery,
  NotificationTemplateUpdate,
  NotificationTestRequest,
  PushTokenRequest,
} from '../contracts/notifications.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../openapi/api-docs.js';
import { AuthenticatedOnly, RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { NotificationsService } from './notifications.service.js';

/** PHASE9_CONTRACT §2 — own inbox, preferences, push tokens (any signed-in user, WEB + MOBILE, own data only). */
@ApiTags('me')
@ApiBearerAuth()
@Controller('me')
@AuthenticatedOnly()
export class MeNotificationsController {
  constructor(private readonly s: NotificationsService) {}

  @Get('notifications')
  @ApiOperation({ summary: 'My notifications, newest first (cursor paging; pagination.nextCursor)' })
  @ApiZodQuery(NotificationListQuery)
  @ApiEnvelope('NotificationItem', { paginated: true, array: true })
  list(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.s.list(auth, parseOrThrow(NotificationListQuery, q));
  }

  @Get('notifications/count')
  @ApiOperation({ summary: 'Unread count' })
  @ApiEnvelope('NotificationCount')
  count(@Auth() auth: AuthContext) {
    return this.s.count(auth);
  }

  @Get('notifications/:id')
  @ApiOperation({
    summary:
      'One of my notifications (Phase 10: push / deep-link open) — marks it read (idempotent). Not mine / unknown → 404',
  })
  @ApiEnvelope('NotificationItem')
  one(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.s.openOne(auth, uuidParam(id));
  }

  @Post('notifications/read')
  @HttpCode(200)
  @ApiOperation({ summary: 'Mark notifications read: { ids } or { all: true }' })
  @ApiZodBody('NotificationReadRequest')
  @ApiEnvelope('NotificationReadResult')
  read(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.markRead(auth, parseOrThrow(NotificationReadRequest, body));
  }

  @Get('notification-preferences')
  @ApiOperation({ summary: 'My channel choices per event (mandatory locked) + effective quiet hours' })
  @ApiEnvelope('NotificationPreferences')
  prefs(@Auth() auth: AuthContext) {
    return this.s.preferences(auth);
  }

  @Put('notification-preferences')
  @ApiOperation({ summary: 'Change my channel choices (409 CONFLICT MANDATORY_EVENT; 409 VERSION_CONFLICT)' })
  @ApiZodBody('NotificationPreferencesUpdate')
  @ApiEnvelope('NotificationPreferences')
  putPrefs(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.putPreferences(auth, parseOrThrow(NotificationPreferencesUpdate, body));
  }

  @Get('preferences')
  @ApiOperation({ summary: 'My language (null = organization default) and the languages the organization offers' })
  @ApiEnvelope('MePreferences')
  myPrefs(@Auth() auth: AuthContext) {
    return this.s.myLanguage(auth);
  }

  @Patch('preferences')
  @ApiOperation({
    summary: 'Set my language (notifications + UI); null = organization default; 400 NOT_IN_LANGUAGES when not offered',
  })
  @ApiZodBody('MePreferencesUpdate')
  @ApiEnvelope('MePreferences')
  setPrefs(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.setLanguage(auth, parseOrThrow(MePreferencesUpdate, body).language);
  }

  @Post('push-tokens')
  @HttpCode(200)
  @RequireChannel('MOBILE')
  @ApiOperation({ summary: 'Register this device push token (idempotent per token; one live token per device)' })
  @ApiZodBody('PushTokenRequest')
  @ApiEnvelope('PushTokenResult')
  addToken(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.registerPushToken(auth, auth.devicePk ?? null, parseOrThrow(PushTokenRequest, body));
  }

  @Delete('push-tokens/:id')
  @RequireChannel('MOBILE')
  @ApiOperation({ summary: 'Remove one of my push tokens' })
  @ApiEnvelope('PushTokenResult')
  delToken(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.s.deletePushToken(auth, uuidParam(id));
  }
}

/** PHASE9_CONTRACT §2 — administration (WEB). */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin/notifications')
@SkipDevice()
@RequireChannel('WEB')
@RequiresModule('notifications')
export class NotificationsAdminController {
  constructor(private readonly s: NotificationsService) {}

  @Get('events')
  @RequireAnyPermission(PERM.notifyTemplateManage, PERM.notifyChannelManage)
  @ApiOperation({ summary: 'Notification events: enabled, urgent, mandatory, default channels, template keys' })
  @ApiEnvelope('NotificationEventRow', { array: true })
  events(@Auth() auth: AuthContext) {
    return this.s.events(auth);
  }

  @Patch('events/:code')
  @RequirePermissions(PERM.notifyChannelManage)
  @ApiOperation({ summary: 'Change an event (409 MANDATORY_EVENT for a platform-mandatory event)' })
  @ApiZodBody('NotificationEventUpdate')
  @ApiEnvelope('NotificationEventRow')
  patchEvent(@Auth() auth: AuthContext, @Param('code') code: string, @Body() body: unknown) {
    return this.s.patchEvent(auth, code, parseOrThrow(NotificationEventUpdate, body));
  }

  @Get('templates')
  @RequireAnyPermission(PERM.notifyTemplateManage, PERM.notifyChannelManage)
  @ApiOperation({ summary: 'Templates per key / channel / locale (PLATFORM default or TENANT override)' })
  @ApiZodQuery(NotificationTemplateQuery)
  @ApiEnvelope('NotificationTemplateRow', { array: true })
  templates(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.s.templates(auth, parseOrThrow(NotificationTemplateQuery, q));
  }

  @Put('templates/:key/:channel/:locale')
  @RequirePermissions(PERM.notifyTemplateManage)
  @ApiOperation({ summary: 'Organization override (400 UNKNOWN_VARIABLE / PUSH_VARIABLE_NOT_ALLOWED)' })
  @ApiZodBody('NotificationTemplateUpdate')
  @ApiEnvelope('NotificationTemplateRow')
  putTemplate(
    @Auth() auth: AuthContext,
    @Param('key') key: string,
    @Param('channel') channel: string,
    @Param('locale') locale: string,
    @Body() body: unknown,
  ) {
    return this.s.putTemplate(auth, key, channel, locale, parseOrThrow(NotificationTemplateUpdate, body));
  }

  @Delete('templates/:key/:channel/:locale')
  @RequirePermissions(PERM.notifyTemplateManage)
  @ApiOperation({ summary: 'Back to the platform text' })
  @ApiEnvelope('NotificationTemplateRow')
  delTemplate(
    @Auth() auth: AuthContext,
    @Param('key') key: string,
    @Param('channel') channel: string,
    @Param('locale') locale: string,
  ) {
    return this.s.deleteTemplate(auth, key, channel, locale);
  }

  @Post('templates/:key/:channel/:locale/preview')
  @HttpCode(200)
  @RequireAnyPermission(PERM.notifyTemplateManage, PERM.notifyChannelManage)
  @ApiOperation({ summary: 'Render with sample data (catalogue variables) + given data' })
  @ApiZodBody('NotificationTemplatePreviewRequest')
  @ApiEnvelope('NotificationTemplatePreview')
  preview(
    @Auth() auth: AuthContext,
    @Param('key') key: string,
    @Param('channel') channel: string,
    @Param('locale') locale: string,
    @Body() body: unknown,
  ) {
    const b = parseOrThrow(NotificationTemplatePreviewRequest, body ?? {});
    return this.s.preview(auth, key, channel, locale, b.data, { subject: b.subject, body: b.body });
  }

  @Get('channels')
  @RequirePermissions(PERM.notifyChannelManage)
  @ApiOperation({ summary: 'Channels: provider, enabled, configured' })
  @ApiEnvelope('NotificationChannelRow', { array: true })
  channels(@Auth() auth: AuthContext) {
    return this.s.channelRows(auth);
  }

  @Patch('channels/:channel')
  @RequirePermissions(PERM.notifyChannelManage)
  @ApiOperation({ summary: 'Switch a channel on / off for the organization (IN_APP cannot be switched off)' })
  @ApiZodBody('NotificationChannelUpdate')
  @ApiEnvelope('NotificationChannelRow')
  patchChannel(@Auth() auth: AuthContext, @Param('channel') channel: string, @Body() body: unknown) {
    return this.s.patchChannel(auth, channel, parseOrThrow(NotificationChannelUpdate, body));
  }

  @Get('deliveries')
  @RequirePermissions(PERM.notifyChannelManage)
  @ApiOperation({ summary: 'Delivery log (organization-wide)' })
  @ApiZodQuery(DeliveryQuery)
  @ApiEnvelope('DeliveryRow', { paginated: true, array: true })
  deliveries(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.s.deliveries(auth, parseOrThrow(DeliveryQuery, q));
  }

  @Post('test')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.notifyChannelManage)
  @ApiOperation({ summary: 'Send a sample notification to me on one channel' })
  @ApiZodBody('NotificationTestRequest')
  @ApiEnvelope('NotificationTestResult')
  test(@Auth() auth: AuthContext, @Body() body: unknown) {
    const b = parseOrThrow(NotificationTestRequest, body);
    return this.s.test(auth, b.eventCode, b.channel);
  }
}

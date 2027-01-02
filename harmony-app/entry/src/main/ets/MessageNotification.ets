import { common, wantAgent, Want, WantAgent } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { notificationManager } from '@kit.NotificationKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { AppConfig } from './AppConfig';

const TAG: string = 'luker.msgnotify';
const DOMAIN: number = 0xE1EC;
const BASE_NOTIFICATION_ID: number = 22000;
// downstream-limit(protocol): HarmonyOS NotificationRequest.id is a 32-bit signed integer.
const INT32_MAX_NOTIFICATION_ID: number = 0x7fffffff;
const REQUEST_TAP_MESSAGE: number = 110;
const ERROR_NOTIFICATION_MISSING: number = 1600007;

/**
 * Completion and failure alert notifications reported by the web frontend.
 *
 * Notifications are published only while the ability is in the background and
 * are automatically dismissed when the user returns to the foreground.
 */
export class MessageNotification {
  private static context: common.UIAbilityContext | null = null;
  private static inBackground: boolean = false;
  private static abilityGeneration: number = 0;
  private static nextNotificationId: number = BASE_NOTIFICATION_ID;
  private static postedIds: Array<number> = [];

  static attach(context: common.UIAbilityContext): void {
    MessageNotification.context = context;
    MessageNotification.inBackground = false;
    MessageNotification.abilityGeneration++;
    MessageNotification.clearDelivered();
  }

  static setInBackground(background: boolean): void {
    MessageNotification.inBackground = background;
    if (!background) {
      MessageNotification.clearDelivered();
    }
  }

  static clearDelivered(): void {
    if (MessageNotification.postedIds.length === 0) {
      return;
    }
    const ids: Array<number> = MessageNotification.postedIds.slice();
    MessageNotification.postedIds = [];
    for (let i = 0; i < ids.length; i++) {
      MessageNotification.cancelById(ids[i]);
    }
  }

  static notifyMessageFinished(rawTitle: string, rawBody: string): void {
    if (!MessageNotification.inBackground) {
      return;
    }
    const context: common.UIAbilityContext | null = MessageNotification.context;
    if (context === null || !MessageNotification.notificationsEnabled()) {
      return;
    }
    const generation: number = MessageNotification.abilityGeneration;
    const notificationId: number = MessageNotification.nextNotificationId;
    MessageNotification.nextNotificationId = notificationId >= INT32_MAX_NOTIFICATION_ID
      ? BASE_NOTIFICATION_ID
      : notificationId + 1;
    MessageNotification.publishAsync(context, generation, notificationId, rawTitle, rawBody);
  }

  private static notificationsEnabled(): boolean {
    try {
      return notificationManager.isNotificationEnabledSync();
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'isNotificationEnabledSync threw: %{public}s', JSON.stringify(e));
      return false;
    }
  }

  private static cancelById(id: number): void {
    try {
      notificationManager.cancel(id).catch((err: BusinessError) => {
        if (err.code !== ERROR_NOTIFICATION_MISSING) {
          hilog.error(DOMAIN, TAG, 'cancel failed: %{public}d %{public}s', err.code, err.message);
        }
      });
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'cancel threw: %{public}s', JSON.stringify(e));
    }
  }

  private static async publishAsync(
    context: common.UIAbilityContext,
    generation: number,
    notificationId: number,
    rawTitle: string,
    rawBody: string,
  ): Promise<void> {
    try {
      const want: Want = {
        bundleName: context.abilityInfo.bundleName,
        abilityName: context.abilityInfo.name
      };
      const agentInfo: wantAgent.WantAgentInfo = {
        wants: [want],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: REQUEST_TAP_MESSAGE,
        actionFlags: [wantAgent.WantAgentFlags.CONSTANT_FLAG]
      };
      const tapAgent: WantAgent = await wantAgent.getWantAgent(agentInfo);
      if (!MessageNotification.inBackground || generation !== MessageNotification.abilityGeneration) {
        return;
      }

      const mgr = context.resourceManager;
      const fallbackTitle: string = mgr.getStringByNameSync(
        AppConfig.isLiteBuild() ? 'notification_title_lite' : 'notification_title');
      const fallbackBody: string = mgr.getStringByNameSync('message_notification_default_body');
      const trimmedTitle: string = String(rawTitle ?? '').trim();
      const trimmedBody: string = String(rawBody ?? '').trim();
      const title: string = trimmedTitle.length > 0 ? trimmedTitle : fallbackTitle;
      const body: string = trimmedBody.length > 0 ? trimmedBody : fallbackBody;

      const request: notificationManager.NotificationRequest = {
        id: notificationId,
        notificationSlotType: notificationManager.SlotType.SOCIAL_COMMUNICATION,
        isAlertOnce: false,
        tapDismissed: true,
        content: {
          notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
          normal: {
            title: title,
            text: body
          }
        },
        wantAgent: tapAgent
      };

      MessageNotification.postedIds.push(notificationId);
      await notificationManager.publish(request);

      if (!MessageNotification.inBackground || generation !== MessageNotification.abilityGeneration) {
        MessageNotification.cancelById(notificationId);
      }
    } catch (e) {
      const err: BusinessError = e as BusinessError;
      hilog.error(DOMAIN, TAG, 'publish failed: %{public}d %{public}s', err.code, err.message);
    }
  }
}

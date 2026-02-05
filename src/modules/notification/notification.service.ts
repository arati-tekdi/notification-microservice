import { BadRequestException, HttpStatus, Injectable } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import axios from "axios";
import { NotificationDto, RawNotificationDto } from "./dto/notificationDto.dto";
import { NotificationAdapterFactory } from "./notificationadapters";
import APIResponse from "src/common/utils/response";
// import * as FCM from 'fcm-node';
// import { SubscribeToDeviceTopicDto } from './dto/subscribtotopic.dto';
import { ConfigService } from "@nestjs/config";
import { TopicNotification } from "./dto/topicnotification .dto";
import { NotificationLog } from "./entity/notificationLogs.entity";
import { Response } from "express";
import { NotificationActions } from "../notification_events/entity/notificationActions.entity";
import { NotificationActionTemplates } from "../notification_events/entity/notificationActionTemplates.entity";
import { NotificationQueue } from "../notification-queue/entities/notificationQueue.entity";
import { AmqpConnection, RabbitSubscribe } from "@nestjs-plus/rabbitmq";
import { NotificationQueueService } from "../notification-queue/notificationQueue.service";
import { APIID } from "src/common/utils/api-id.config";
import { EmailAdapter } from "src/modules/notification/adapters/emailService.adapter";
import { SmsAdapter } from "src/modules/notification/adapters/smsService.adapter";
import { WhatsappViaGupshupAdapter } from "./adapters/whatsappViaGupshup.adapter";
import {
  SUCCESS_MESSAGES,
  ERROR_MESSAGES,
} from "src/common/utils/constant.util";
import { LoggerUtil } from "src/common/logger/LoggerUtil";

@Injectable()
export class NotificationService {
  // private readonly fcm: FCM;
  private readonly fcmkey;
  private readonly fcmurl;

  constructor(
    @InjectRepository(NotificationLog)
    private readonly notificationLogRepository: Repository<NotificationLog>,
    @InjectRepository(NotificationActions)
    private readonly notificationActions: Repository<NotificationActions>,
    @InjectRepository(NotificationActionTemplates)
    private readonly notificationActionTemplates: Repository<NotificationActionTemplates>,
    @InjectRepository(NotificationQueue)
    private readonly notificationQueue: Repository<NotificationQueue>,
    private readonly notificationQueueService: NotificationQueueService,
    private readonly adapterFactory: NotificationAdapterFactory,
    private readonly configService: ConfigService,
    private readonly amqpConnection: AmqpConnection,
    private emailService: EmailAdapter,
    private smsService: SmsAdapter,
    private whatsappViaGupshup: WhatsappViaGupshupAdapter
  ) {
    this.fcmkey = this.configService.get("FCM_KEY");
    this.fcmurl = this.configService.get("FCM_URL");
    // this.fcm = new FCM(this.fcmkey);
  }

  async sendNotification(
    notificationDto: NotificationDto,
    userId: string,
    response: Response
  ): Promise<APIResponse> {
    const apiId = APIID.SEND_NOTIFICATION;
    const serverResponses: Record<string, { data: any[]; errors: any[] }> = {
      email: { data: [], errors: [] },
      sms: { data: [], errors: [] },
      push: { data: [], errors: [] },
    };

    try {
      const { email, push, sms, context, replacements, key } = notificationDto;
      // Check if notification template exists
      const notification_event = await this.notificationActions.findOne({
        where: { context, key },
      });
      if (!notification_event) {
        LoggerUtil.error(
          `template not found with this ${context} and ${key}`,
          ERROR_MESSAGES.TEMPLATE_NOTFOUND,
          apiId,
          userId
        );
        throw new BadRequestException(ERROR_MESSAGES.TEMPLATE_NOTFOUND);
      }

      // Prepare promises based on provided notification types
      const promises: Array<{ promise: Promise<any>; channel: string }> = [];

      if (email && email.receipients && email.receipients.length > 0) {
        const promise = this.notificationHandler(
          "email",
          email.receipients,
          "email",
          replacements,
          notificationDto,
          notification_event,
          userId
        );
        promises.push({ promise, channel: "email" });
      }

      if (sms && sms.receipients && sms.receipients.length > 0) {
        LoggerUtil.log(`[SMS] Starting SMS notification for ${sms.receipients.length} recipient(s)`, apiId, userId);
        LoggerUtil.log(`[SMS] Recipients: ${JSON.stringify(sms.receipients)}`, apiId, userId);
        LoggerUtil.log(`[SMS] Context: ${context}, Key: ${key}`, apiId, userId);
        const promise = this.notificationHandler(
          "sms",
          sms.receipients,
          "sms",
          replacements,
          notificationDto,
          notification_event,
          userId
        );
        promises.push({ promise, channel: "sms" });
      }

      if (push && push.receipients && push.receipients.length > 0) {
        const promise = this.notificationHandler(
          "push",
          push.receipients,
          "push",
          replacements,
          notificationDto,
          notification_event,
          userId
        );
        promises.push({ promise, channel: "push" });
      }
      // Process all notification promises
      LoggerUtil.log(`[NOTIFICATION] Processing ${promises.length} notification promise(s)`, apiId, userId);
      const results = await Promise.allSettled(promises.map((p) => p.promise));
      LoggerUtil.log(`[NOTIFICATION] All promises settled. Results: ${results.length}`, apiId, userId);
      
      // Map each result back to the appropriate channel
      if (notificationDto.isQueue) {
        results.forEach((result, index) => {
          const channel = promises[index].channel;
          LoggerUtil.log(`[${channel.toUpperCase()}] Processing result ${index + 1}/${results.length}, status: ${result.status}`, apiId, userId);
          if (result.status === "fulfilled") {
            const notifications = result.value;
            if (notifications.status === 200) {
              serverResponses[channel].data.push(notifications);
              LoggerUtil.log(`[${channel.toUpperCase()}] Successfully queued notification`, apiId, userId);
            } else {
              const errorDetails = {
                recipient: notifications.recipient,
                error: notifications.error || notifications.result,
                status: notifications.status,
                fullNotification: notifications
              };
              LoggerUtil.error(`[${channel.toUpperCase()}] Queue notification failed: ${JSON.stringify(errorDetails, null, 2)}`, null, apiId, userId);
              serverResponses[channel].errors.push({
                recipient: notifications.recipient,
                error: notifications.error || notifications.result,
                code: notifications.status,
              });
            }
          } else {
            const errorDetails = {
              message: result.reason?.message || 'Unknown error',
              status: result.reason?.status || 500,
              stack: result.reason?.stack,
              name: result.reason?.name,
              response: result.reason?.response?.data,
              fullError: result.reason
            };
            LoggerUtil.error(`[${channel.toUpperCase()}] Promise rejected in queue mode: ${JSON.stringify(errorDetails, null, 2)}`, result.reason, apiId, userId);
            serverResponses[channel].errors.push({
              error: result.reason?.message || 'Unknown error occurred',
              code: result.reason?.status || 500,
            });
          }
        });
      } else {
        results.forEach((result, index) => {
          const channel = promises[index].channel;
          if (result.status === "fulfilled") {
            const notifications = result.value;
            notifications.forEach((notification) => {
              if (notification.status === 200) {
                serverResponses[channel].data.push(notification);
              } else {
                const errorDetails = {
                  recipient: notification.recipient,
                  error: notification.error || notification.result,
                  status: notification.status,
                  fullNotification: notification
                };
                LoggerUtil.error(`[${channel.toUpperCase()}] Notification failed for recipient ${notification.recipient}: ${JSON.stringify(errorDetails, null, 2)}`, null, apiId, userId);
                serverResponses[channel].errors.push({
                  recipient: notification.recipient,
                  error: notification.error || notification.result,
                  code: notification.status,
                });
              }
            });
          } else {
            serverResponses[channel].errors.push({
              error: result.reason?.message,
              code: result.reason?.status,
            });
          }
        });
      }
      // Only return channels with data or errors
      const finalResponses = Object.fromEntries(
        Object.entries(serverResponses).filter(
          ([_, { data, errors }]) => data.length > 0 || errors.length > 0
        )
      );

      return response
        .status(HttpStatus.OK)
        .json(APIResponse.success(apiId, finalResponses, "OK"));
    } catch (e) {
      LoggerUtil.error(`Error: ${e}`, e, apiId, userId);
      throw e;
    }
  }
  // Helper function to handle sending notifications for a specific channel
  async notificationHandler(
    channel,
    recipients,
    type,
    replacements,
    notificationDto,
    notification_event,
    userId
  ) {
    if (
      recipients &&
      recipients.length > 0 &&
      Object.keys(recipients).length > 0
    ) {
      const notification_details = await this.notificationActionTemplates.find({
        where: { actionId: notification_event.actionId, type },
      });
      if (notification_details.length === 0) {
        LoggerUtil.error(
          ERROR_MESSAGES.TEMPLATE_CONFIG_NOTFOUND,
          `/Send ${channel} Notification`,
          userId
        );
        throw new BadRequestException(
          `${ERROR_MESSAGES.TEMPLATE_CONFIG_NOTFOUND} ${type}`
        );
      }
      let bodyText;
      let subject;
      let image;
      let link;
      bodyText = notification_details[0].body;
      subject = notification_details[0].subject;
      image = notification_details[0]?.image;
      link = notification_details[0]?.link;

      // Ensure replacements are in the correct format
      if (typeof replacements !== "object" || replacements === null) {
        replacements = {};
      }

      // Extract placeholders from the templates
      const subjectPlaceholders = this.extractPlaceholders(subject);
      const bodyPlaceholders = this.extractPlaceholders(bodyText);

      // Validate that all placeholders are present in the replacements object
      this.validatePlaceholders(
        [...subjectPlaceholders, ...bodyPlaceholders],
        replacements
      );

      // Replace placeholders in subject and bodyText
      subject = this.replacePlaceholders(subject, replacements);
      bodyText = this.replacePlaceholders(bodyText, replacements);

      const notificationDataArray = recipients.map((recipient) => {
        return {
          subject: subject,
          body: bodyText,
          recipient: recipient,
          key: notification_event.key,
          context: notificationDto.context,
          channel: type,
          context_id: notification_event.actionId,
          image: image || null,
          link: link || null,
          replacements: replacements,
        };
      });

      if (notificationDto.isQueue) {
        try {
          LoggerUtil.log(`[${channel.toUpperCase()}] Saving ${notificationDataArray.length} notification(s) to queue`, null, userId);
          const saveQueue = await this.saveNotificationQueue(
            notificationDataArray
          );
          if (saveQueue.length === 0) {
            LoggerUtil.error(`[${channel.toUpperCase()}] Queue save returned empty array`, null, null, userId);
            throw new Error(ERROR_MESSAGES.NOTIFICATION_QUEUE_SAVE_FAILED);
          }
          LoggerUtil.log(`[${channel.toUpperCase()}] Successfully saved ${saveQueue.length} notification(s) to queue`, null, userId);
          return {
            status: 200,
            message: SUCCESS_MESSAGES.NOTIFICATION_QUEUE_SAVE_SUCCESSFULLY,
          };
        } catch (error) {
          LoggerUtil.error(
            `[${channel.toUpperCase()}] ${ERROR_MESSAGES.NOTIFICATION_QUEUE_SAVE_FAILED}`,
            error,
            SUCCESS_MESSAGES.MESSAGES_SAVING_IN_QUEUE,
            userId
          );
          LoggerUtil.error(`[${channel.toUpperCase()}] Queue save error details: ${JSON.stringify({
            message: error?.message,
            stack: error?.stack,
            name: error?.name,
            notificationCount: notificationDataArray.length
          }, null, 2)}`, error, null, userId);
          throw new Error(ERROR_MESSAGES.NOTIFICATION_QUEUE_SAVE_FAILED);
        }
      } else {
        LoggerUtil.log(`[${channel.toUpperCase()}] Sending ${notificationDataArray.length} notification(s) directly via adapter`, null, userId);
        LoggerUtil.log(`[${channel.toUpperCase()}] Notification data: ${JSON.stringify(notificationDataArray.map(n => ({ recipient: n.recipient, body: n.body?.substring(0, 50) + '...' })), null, 2)}`, null, userId);
        try {
          const adapter = this.adapterFactory.getAdapter(type);
          const result = await adapter.sendNotification(notificationDataArray);
          LoggerUtil.log(`[${channel.toUpperCase()}] Adapter returned result: ${JSON.stringify(result?.map ? result.map(r => ({ recipient: r.recipient, status: r.status })) : result, null, 2)}`, null, userId);
          return result;
        } catch (error) {
          LoggerUtil.error(`[${channel.toUpperCase()}] Adapter sendNotification failed`, error, null, userId);
          LoggerUtil.error(`[${channel.toUpperCase()}] Adapter error details: ${JSON.stringify({
            message: error?.message,
            stack: error?.stack,
            name: error?.name,
            response: error?.response?.data,
            status: error?.response?.status
          }, null, 2)}`, error, null, userId);
          throw error;
        }
      }
    }
  }

  replacePlaceholders(template, replacements) {
    return template.replace(/{(\w+)}/g, (match, key) => {
      return replacements[match] || match; // Replace with the value or keep the placeholder
    });
  }

  // Function to extract placeholders from the template
  extractPlaceholders(template: string): string[] {
    const regex = /{(\w+)}/g;
    const matches = [];
    let match;
    while ((match = regex.exec(template)) !== null) {
      matches.push(match[0]);
    }
    return matches;
  }

  // Function to validate that all placeholders have corresponding replacements
  validatePlaceholders(
    placeholders: string[],
    replacements: { [key: string]: string }
  ): void {
    const missingReplacements = placeholders.filter(
      (placeholder) => !replacements.hasOwnProperty(placeholder)
    );
    if (missingReplacements.length > 0) {
      throw new BadRequestException(
        `Missing replacements for placeholders: ${missingReplacements.join(
          ", "
        )}`
      );
    }
  }

  //Provider which store in Queue
  async saveNotificationQueue(notificationDataArray) {
    const arrayofResult = await this.notificationQueue.save(
      notificationDataArray
    );
    if (arrayofResult) {
      if (this.amqpConnection) {
        try {
          for (const result of arrayofResult) {
            this.amqpConnection.publish(
              "notification.exchange",
              "notification.route",
              result,
              { persistent: true }
            );
          }
        } catch (e) {
          LoggerUtil.error(
            ERROR_MESSAGES.NOTIFICATION_SAVE_ERROR_IN_RABBITMQ,
            e
          );
          throw e;
        }
      }
      return arrayofResult;
    }
  }

  @RabbitSubscribe({
    exchange: "notification.exchange",
    routingKey: "notification.route",
    queue: "notification.queue",
  })
  async handleNotification(notification, message: any, retryCount = 3) {
    try {
      const adapter = this.adapterFactory.getAdapter(notification.channel);
      await adapter.sendNotification([notification]);
      const updateQueueDTO = {
        status: true,
        retries: 3 - retryCount,
        last_attempted: new Date(),
      };
      await this.notificationQueueService.updateQueue(
        notification.id,
        updateQueueDTO
      );
    } catch (error) {
      if (retryCount > 0) {
        setTimeout(async () => {
          await this.handleNotification(notification, message, retryCount - 1);
        }, 2000);
      } else {
        const updateQueueDTO = { last_attempted: new Date(), retries: 3 };
        await this.notificationQueueService.updateQueue(
          notification.id,
          updateQueueDTO
        );
      }
    }
  }

  // async subscribeToDeviceTopicFromDB(requestBody: SubscribeToDeviceTopicDto) {
  //   try {
  //     const { deviceId, topicName } = requestBody;
  //     await this.fcm.subscribeToTopic(deviceId, topicName, (err, response) => {
  //       if (err) {
  //         console.error('Error subscribing to topic:', err);
  //         throw err;
  //       }
  //     });
  //   } catch (error) {
  //     this.logger.error(
  //       `Failed to Subscribe to topic ${requestBody.topicName}`,
  //       error,
  //       '/Not able to subscribe to topic',
  //     );
  //     throw error;
  //   }

  // }

  // async unsubscribeFromTopic(requestBody: SubscribeToDeviceTopicDto) {
  //   try {
  //     const { deviceId, topicName } = requestBody;
  //     if (deviceId.length > 0) {
  //       await this.fcm.unsubscribeToTopic(deviceId, topicName, (err, response) => {
  //         if (err) {
  //           throw err; // Handle the error as needed
  //         }
  //       });
  //     }
  //   } catch (error) {
  //     this.logger.error(
  //       `Failed to UnSubscribe to topic ${requestBody.topicName}`,
  //       error,
  //       '/Not able to Unsubscribe to topic',
  //     );
  //     throw error;
  //   }
  // }

  async sendTopicNotification(requestBody: TopicNotification) {
    try {
      const topic_name = requestBody.topic_name;
      const fcmUrl = this.fcmurl;
      const fcmKey = this.fcmkey;
      const notificationData = {
        notification: {
          title: requestBody.title,
          body: requestBody.body,
          image: requestBody.image,
          navigate_to: requestBody.navigate_to,
        },
        to: `/topics/${topic_name}`,
      };

      const response = await axios.post(fcmUrl, notificationData, {
        headers: {
          "Content-Type": "application/json",
          Authorization: `key=${fcmKey}`,
        },
      });
      return {
        message: SUCCESS_MESSAGES.NOTIFICATION_SENT_SUCCESSFULLY,
        status: response.status,
      };
    } catch (e) {
      LoggerUtil.error(
        ERROR_MESSAGES.NOTIFICATION_SEND_FAILED(requestBody.topic_name),
        e.toString(),
        ERROR_MESSAGES.TOPIC_NOTIFICATION_FAILED
      );
      return {
        message: ERROR_MESSAGES.TOPIC_NOTIFICATION_FAILED,
        status: e.response.status,
      };
    }
  }

  async saveNotificationLogs(notificationLogs: NotificationLog) {
    try {
      await this.notificationLogRepository.save(notificationLogs);
      LoggerUtil.log(`Notification log saved successfully for recipient: ${notificationLogs.recipient}`);
    } catch (e) {
      // Extract safe error details (avoid circular JSON)
      const errorMessage = e?.message || e?.name || String(e) || 'Unknown error';
      const errorDetails = {
        message: errorMessage,
        name: e?.name,
        code: e?.code,
        sqlState: e?.sqlState,
        sqlMessage: e?.sqlMessage,
        stack: e?.stack ? String(e.stack).substring(0, 500) : undefined
      };
      const safeErrorString = JSON.stringify(errorDetails, null, 2);
      
      LoggerUtil.error(
        ERROR_MESSAGES.NOTIFICATION_LOG_SAVE_FAILED,
        safeErrorString
      );
      
      // Log the notification data that failed to save for debugging
      LoggerUtil.error(
        `Failed to save notification log data: ${JSON.stringify({
          recipient: notificationLogs.recipient,
          type: notificationLogs.type,
          context: notificationLogs.context,
          action: notificationLogs.action,
          status: notificationLogs.status
        }, null, 2)}`,
        safeErrorString
      );
      
      // Don't throw - log saving failure shouldn't break the notification sending
      // The notification was already sent, we just couldn't log it
      // If you want to throw, uncomment the line below:
      // throw new Error(`${ERROR_MESSAGES.NOTIFICATION_LOG_SAVE_FAILED}: ${errorMessage}`);
    }
  }

  // // proper working function
  // async sendWhatsappMessage(
  //   notificationData: NotificationWhatsapp,
  // ): Promise<any> {
  //   const accountSid = process.env.TWILIO_ACCOUNT_SID;
  //   const authToken = process.env.TWILIO_AUTH_TOKEN;

  //   const twilio = require('twilio');
  //   const client = twilio(accountSid, authToken);

  //   try {
  //     const message = await client.messages.create({
  //       body: notificationData.message,
  //       from: 'whatsapp:+14155238886',
  //       to: `whatsapp: ${ notificationData.to }`,
  //     });
  //     this.logger.info('Message sent successfully to whatsapp');

  //     // console.log('Message sent successfully');
  //     return message;
  //   } catch (error) {
  //     console.error('Error sending message:', error.message);
  //     this.logger.error('Message not sent');

  //     throw new Error(error.message);
  //   }
  // }

  // async sendTelegramMessage(notificationData: NotificationTelegram) {
  //   const botToken = process.env.Bot_Token;
  //   const TELEGRAM_API_BASE_URL = `https://api.telegram.org/bot${botToken}`;

  //   if (!notificationData.chatId) {
  //     throw new Error('chatId is required');
  //   }

  //   const url = `${TELEGRAM_API_BASE_URL}/sendMessage`;
  //   const params = {
  //     chat_id: notificationData.chatId,
  //     text: notificationData.text,
  //   };
  //   console.log(params);

  //   try {
  //     console.log('Sending message with params:', params);

  //     const response = await axios.post(url, params);
  //     console.log('Response:', response.data);
  //     this.logger.info('message sent to telegram');
  //     return response.data;
  //   } catch (error) {
  //     console.error(
  //       `Error sending message: ${error.message}. Status Code: ${error.response?.status}`,
  //     );

  //     throw new Error(
  //       `Error sending message: ${error.message}. Status Code: ${error.response?.status}`,
  //     );
  //   }
  // }

  // logger = createLogger({
  //   transports: [
  //     new transports.File({
  //       dirname: 'logs',
  //       filename: 'combined.log',
  //     }),
  //     new transports.File({
  //       dirname: 'logs',
  //       filename: 'error.log',
  //       level: 'error',
  //     }),
  //     new transports.Console({
  //       level: 'info',
  //     }),
  //   ],
  //   format: format.combine(
  //     format.timestamp(),
  //     format.printf(({ timestamp, level, message, service }) => {
  //       return (
  //         `${timestamp} ${level.toUpperCase()} [${service},,]: ${message}` +
  //         ' notification.service.ts :: send'
  //       );
  //     }),
  //   ),
  //   defaultMeta: {
  //     service: 'SIP-Notification-Service',
  //   },
  // });

  //fetch sub as userId from token
  getUserIdFromToken(token: string) {
    const payloadBase64 = token.split(".")[1]; // Get the payload part
    const payloadJson = Buffer.from(payloadBase64, "base64").toString("utf-8"); // Decode Base64
    const payload = JSON.parse(payloadJson); // Convert to JSON
    return payload.sub;
  }

  async sendRawNotification(
    rawNotificationDto: RawNotificationDto,
    userId: string,
    response: Response
  ): Promise<APIResponse> {
    const apiId = APIID.SEND_NOTIFICATION;
    const serverResponses: Record<string, { data: any[]; errors: any[] }> = {
      email: { data: [], errors: [] },
      sms: { data: [], errors: [] },
      whatsapp: { data: [], errors: [] },
    };

    try {
      const { email, sms, whatsapp } = rawNotificationDto;

      const promises: Array<{ promise: Promise<any>; channel: string }> = [];

      if (email && email.to && email.to.length > 0) {
        if (!email.subject || !email.body) {
          throw new BadRequestException("Email subject and body are required");
        }
        const emailPromises = email.to.map((to) => {
          const singleEmailData = {
            to: to,
            from: email.from || process.env.DEFAULT_EMAIL_SENDER,
            subject: email.subject,
            body: email.body,
            isHtml: true,
          };
          return this.emailService.sendRawEmails(singleEmailData);
        });

        promises.push({
          promise: Promise.all(emailPromises),
          channel: "email",
        });
      }

      if (sms && sms.to && sms.to.length > 0) {
        if (!sms.body) {
          throw new BadRequestException("SMS body is required");
        }

        // Fixed: Use sms properties instead of email properties
        const smsPromises = sms.to.map((recipient) => {
          const singleSmsData = {
            to: recipient,
            from: sms.from || process.env.DEFAULT_SMS_SENDER,
            body: sms.body,
          };
          return this.smsService.sendRawSmsMessages(singleSmsData);
        });

        promises.push({
          promise: Promise.all(smsPromises),
          channel: "sms",
        });
      }

      if (whatsapp && whatsapp.to && whatsapp.to.length > 0) {
        if (!whatsapp.templateId || !whatsapp.templateParams) {
          throw new BadRequestException(
            "WhatsApp templateId and templateParams are required for raw sending."
          );
        }

        if (!whatsapp.gupshupSource || !whatsapp.gupshupApiKey) {
          throw new BadRequestException(
            "WhatsApp gupshupSource and gupshupApiKey are required for raw sending."
          );
        }

        const whatsappPromises = whatsapp.to.map((recipient) => {
          const singleWhatsappData = {
            to: recipient,
            templateId: whatsapp.templateId,
            templateParams: whatsapp.templateParams,
            gupshupSource: whatsapp.gupshupSource,
            gupshupApiKey: whatsapp.gupshupApiKey,
          };
          // Use the dedicated template sending method from the adapter
          return this.whatsappViaGupshup.sendTemplateMessage(
            singleWhatsappData
          );
        });

        promises.push({
          promise: Promise.all(whatsappPromises),
          channel: "whatsapp",
        });
      }

      const results = await Promise.allSettled(promises.map((p) => p.promise));

      results.forEach((result, index) => {
        const channel = promises[index].channel;

        if (!serverResponses[channel]) {
          serverResponses[channel] = { data: [], errors: [] };
        }

        if (result.status === "fulfilled") {
          const notifications = (result.value || []).flat();
          console.log(result.value, "Shubham");
          notifications.forEach((notification) => {
            const status = notification.status;

            if (status === 200) {
              serverResponses[channel].data.push(notification);
            } else {
              serverResponses[channel].errors.push({
                recipient:
                  notification.recipient || notification.to || "unknown",
                error:
                  notification.error || notification.message || "Unknown error",
                code: status || 500,
              });
            }
          });
        } else {
          serverResponses[channel].errors.push({
            error: result.reason?.message || "Unhandled rejection",
            code: result.reason?.status || 500,
          });
        }
      });

      // Filter empty channels
      const finalResponses = Object.fromEntries(
        Object.entries(serverResponses).filter(
          ([_, { data, errors }]) => data.length > 0 || errors.length > 0
        )
      );

      return response
        .status(HttpStatus.OK)
        .json(APIResponse.success(apiId, finalResponses, "OK"));
    } catch (e) {
      LoggerUtil.error(`Error: ${e}`, e, apiId, userId);
      throw e;
    }
  }
}

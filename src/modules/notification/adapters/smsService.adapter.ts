import { BadRequestException, Inject, Injectable, forwardRef } from "@nestjs/common";
import { NotificationServiceInterface } from "../interface/notificationService";
import { NotificationDto } from "../dto/notificationDto.dto";
import { NotificationActions } from "src/modules/notification_events/entity/notificationActions.entity";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { NotificationActionTemplates } from "src/modules/notification_events/entity/notificationActionTemplates.entity";
import { ConfigService } from "@nestjs/config";
import { NotificationLog } from "../entity/notificationLogs.entity";
import { NotificationService } from "../notification.service";
import { LoggerUtil } from "src/common/logger/LoggerUtil";
import { ERROR_MESSAGES, SUCCESS_MESSAGES } from "src/common/utils/constant.util";
import { SNSClient, PublishCommand } from "@aws-sdk/client-sns";
import { SMS_PROVIDER } from "src/common/utils/constant.util";
import axios from "axios";
import { createReplacementsForMsg91, isValidMobileNumber } from "./smsAdapter.util";

export interface RawSmsData {
    to: string;
    body: string;
    from?: string;
  }

@Injectable()
export class SmsAdapter implements NotificationServiceInterface {
    private readonly smsProvider: string;

    // For twillio
    private readonly twilioAccountSid: string;
    private readonly twilioAuthToken: string;
    private readonly twilioSmsFrom: string;

    // For AWS SNS 
    private readonly snsClient: SNSClient;
    private readonly awsSmsSenderId: string;

    // For MSG91
    private readonly authKey;
    private readonly msg91url;

    constructor(
        @Inject(forwardRef(() => NotificationService)) private readonly notificationServices: NotificationService,
        private readonly configService: ConfigService,
        @InjectRepository(NotificationActions)
        private notificationEventsRepo: Repository<NotificationActions>,
        @InjectRepository(NotificationActionTemplates)
        private notificationTemplateConfigRepository: Repository<NotificationActionTemplates>,
    ) {
        // Determine SMS provider from environment
        this.smsProvider = this.configService.get('SMS_PROVIDER', SMS_PROVIDER.AWS_SNS); // Default to AWS if not specified

        // Initialize provider-specific configurations
        if (this.smsProvider === SMS_PROVIDER.TWILIO) {
            this.twilioAccountSid = this.configService.get('TWILIO_ACCOUNT_SID');
            this.twilioAuthToken = this.configService.get('TWILIO_AUTH_TOKEN');
            this.twilioSmsFrom = this.configService.get('SMS_FROM');
            LoggerUtil.log(`SMS Provider configured: Twilio`);
        } else if (this.smsProvider === SMS_PROVIDER.AWS_SNS) {
            this.snsClient = new SNSClient({
                region: this.configService.get('AWS_REGION'),
                credentials: {
                    accessKeyId: this.configService.get('AWS_ACCESS_KEY_ID'),
                    secretAccessKey: this.configService.get('AWS_SECRET_ACCESS_KEY'),
                },
            });
            this.awsSmsSenderId = this.configService.get('AWS_SNS_SENDER_ID');
            LoggerUtil.log(`SMS Provider configured: AWS SNS`);
        } else if (this.smsProvider === SMS_PROVIDER.MSG_91) {
            this.authKey = this.configService.get('MSG91_AUTH_KEY');
            this.msg91url = this.configService.get('MSG91_URL');
        } else {
            LoggerUtil.error(`Invalid SMS provider configured: ${this.smsProvider}`);
            throw new Error(`Invalid SMS provider: ${this.smsProvider}. Supported providers are TWILIO and AWS_SNS.`);
        }
    }

    async sendNotification(notificationDataArray) {
        const results = [];
        for (const notificationData of notificationDataArray) {
            try {
                const recipient = notificationData.recipient;
                if (!isValidMobileNumber(recipient)) {
                    throw new BadRequestException(ERROR_MESSAGES.INVALID_MOBILE_NUMBER);
                }

                const smsNotificationDto = {
                    body: notificationData.body,
                    recipient: recipient,
                    context: notificationData.context,
                    key: notificationData.key,
                    subject: notificationData.subject,
                    replacements: notificationData.replacements,
                };

                const result = await this.send(smsNotificationDto);

                results.push({
                    recipient: recipient,
                    status: 200,
                    result: SUCCESS_MESSAGES.SMS_NOTIFICATION_SEND_SUCCESSFULLY,
                });
            } catch (error) {
                // Extract proper error details from AWS SDK error (avoid circular references)
                const errorMessage = error?.message || error?.name || error?.toString() || 'Unknown error';
                const errorDetails = {
                    message: errorMessage,
                    name: error?.name,
                    code: error?.$metadata?.httpStatusCode || error?.code,
                    requestId: error?.$metadata?.requestId,
                    awsError: error?.$fault,
                    stack: error?.stack ? String(error.stack).substring(0, 500) : undefined // Limit stack trace length
                };
                
                // Convert error to safe string representation (avoid circular JSON)
                const safeErrorString = JSON.stringify(errorDetails, null, 2);
                LoggerUtil.error('Failed to send SMS notification', safeErrorString);
                
                results.push({
                    recipient: notificationData.recipient,
                    status: 'error',
                    error: `SMS not sent: ${errorMessage}`,
                    errorDetails: errorDetails
                });
            }
        }
        return results;
    }

    private createNotificationLog(notificationDto: NotificationDto, subject, key, body, recipient: string): NotificationLog {
        const notificationLogs = new NotificationLog();
        notificationLogs.context = notificationDto.context;
        notificationLogs.subject = subject;
        notificationLogs.body = body;
        notificationLogs.action = key;
        notificationLogs.type = 'sms';
        notificationLogs.recipient = recipient;
        return notificationLogs;
    }

    async send(notificationData) {
        LoggerUtil.log(`SMS Send called with provider: ${this.smsProvider}`);
        LoggerUtil.log(`Original notification data: ${JSON.stringify(notificationData, null, 2)}`);
        
        const notificationLogs = this.createNotificationLog(
            notificationData,
            notificationData.subject,
            notificationData.key,
            notificationData.body,
            notificationData.recipient
        );

        try {
            let response;

            if (this.smsProvider === SMS_PROVIDER.TWILIO) {
                response = await this.sendViaTwilio(notificationData);
            } else if (this.smsProvider === SMS_PROVIDER.AWS_SNS) {
                response = await this.sendViaAwsSns(notificationData);
            } else if (this.smsProvider === SMS_PROVIDER.MSG_91) {
                LoggerUtil.log(`MSG91 - Before replacements processing: ${JSON.stringify(notificationData.replacements, null, 2)}`);
                
                // FIX: Don't modify the original replacements object, create a copy
                const processedReplacements = notificationData.replacements ? { ...notificationData.replacements } : {};
                createReplacementsForMsg91(processedReplacements);
                
                LoggerUtil.log(`MSG91 - After replacements processing: ${JSON.stringify(processedReplacements, null, 2)}`);
                
                // Create a new notification data object with processed replacements
                const msg91NotificationData = {
                    ...notificationData,
                    replacements: processedReplacements
                };
                
                LoggerUtil.log(`MSG91 - Final notification data: ${JSON.stringify(msg91NotificationData, null, 2)}`);
                response = await this.sendViaMsg91(msg91NotificationData);
            }
            LoggerUtil.log(SUCCESS_MESSAGES.SMS_NOTIFICATION_SEND_SUCCESSFULLY);
            notificationLogs.status = true;
            await this.notificationServices.saveNotificationLogs(notificationLogs);
            return response;
        } catch (error) {
            // Extract proper error details from AWS SDK error (avoid circular references)
            const errorMessage = error?.message || error?.name || error?.toString() || 'Unknown error';
            const errorDetails = {
                message: errorMessage,
                name: error?.name,
                code: error?.$metadata?.httpStatusCode || error?.code,
                requestId: error?.$metadata?.requestId,
                awsError: error?.$fault,
                stack: error?.stack ? String(error.stack).substring(0, 500) : undefined // Limit stack trace length
            };
            
            // Convert error to safe string representation (avoid circular JSON)
            const safeErrorString = JSON.stringify(errorDetails, null, 2);
            LoggerUtil.error(ERROR_MESSAGES.SMS_NOTIFICATION_FAILED, safeErrorString);
            
            notificationLogs.status = false;
            notificationLogs.error = `${errorMessage} | Code: ${errorDetails.code} | RequestId: ${errorDetails.requestId || 'N/A'}`;
            await this.notificationServices.saveNotificationLogs(notificationLogs);
            throw error;
        }
    }

    private async sendViaTwilio(notificationData) {
        const twilio = require('twilio');
        const client = twilio(this.twilioAccountSid, this.twilioAuthToken);

        const message = await client.messages.create({
            from: `${this.twilioSmsFrom}`,
            to: `+91${notificationData.recipient}`,
            body: notificationData.body,
        });

        return message;
    }

    private async sendViaAwsSns(notificationData) {
        LoggerUtil.log(`AWS SNS - Sender ID: ${this.awsSmsSenderId}`);
        LoggerUtil.log(`AWS SNS - Sending to: +91${notificationData.recipient}`);
        
        const command = new PublishCommand({
            Message: notificationData.body,
            PhoneNumber: `+91${notificationData.recipient}`,
            MessageAttributes: {
                'AWS.SNS.SMS.SenderID': {
                    DataType: 'String',
                    StringValue: this.awsSmsSenderId,
                },
                'AWS.SNS.SMS.SMSType': {
                    DataType: 'String',
                    StringValue: 'Transactional',
                },
            },
        });

        try {
            const response = await this.snsClient.send(command);
            LoggerUtil.log(`AWS SNS - Message published successfully. MessageId: ${response.MessageId}`);
            return response;
        } catch (error) {
            // Log detailed AWS error information
            const awsError = {
                name: error?.name,
                message: error?.message,
                code: error?.$metadata?.httpStatusCode || error?.code,
                requestId: error?.$metadata?.requestId,
                fault: error?.$fault,
                region: this.configService.get('AWS_REGION'),
                phoneNumber: `+91${notificationData.recipient}`,
                senderId: this.awsSmsSenderId
            };
            LoggerUtil.error(`AWS SNS Publish failed: ${JSON.stringify(awsError, null, 2)}`);
            throw error;
        }
    }

    private async sendRawSms(smsData: RawSmsData) {
        const notificationLog = new NotificationLog();
        notificationLog.context = 'raw-sms';
        notificationLog.body = smsData.body;
        notificationLog.action = 'send-raw-sms';
        notificationLog.type = 'sms';
        notificationLog.recipient = smsData.to;
    
        try {
            let response;
    
            const notificationData = {
                recipient: smsData.to,
                body: smsData.body,
            };
    
            if (this.smsProvider === SMS_PROVIDER.TWILIO) {
                response = await this.sendViaTwilio(notificationData);
            } else if (this.smsProvider === SMS_PROVIDER.AWS_SNS) {
                response = await this.sendViaAwsSns(notificationData);
            } else if (this.smsProvider === SMS_PROVIDER.MSG_91) {
                // For raw SMS with MSG91, we still need to use template-based approach
                // but we can use a generic template or send via their flow SMS API
                // Note: For true raw SMS, you might need to use MSG91's flow SMS API instead of template API
                const axiosResponse = await axios.post(this.msg91url, {
                    template_id: this.configService.get('MSG91_DEFAULT_TEMPLATE_ID'),
                    recipients: [{
                        mobiles: `91${smsData.to}`,
                        // For raw SMS, you might need to configure a generic template with {MESSAGE} variable
                        MESSAGE: smsData.body,
                    }],
                }, {
                    headers: {
                        "Content-Type": "application/json",
                        accept: "application/json",
                        authkey: this.authKey,
                    },
                });
    
                // Extract only the necessary data to avoid circular references
                response = {
                    data: axiosResponse.data,
                    status: axiosResponse.status,
                    statusText: axiosResponse.statusText,
                    // Create a mock structure similar to AWS SNS response for consistency
                    $metadata: {
                        httpStatusCode: axiosResponse.status
                    },
                    // Extract MessageId from MSG91 response if available
                    MessageId: axiosResponse.data?.request_id || axiosResponse.data?.message_id || `msg91-${Date.now()}`
                };
            }
    
            console.log(response, "Shubham");
            notificationLog.status = true;
            await this.notificationServices.saveNotificationLogs(notificationLog);
            return response;
        } catch (error) {
            // Extract proper error details from AWS SDK error (avoid circular references)
            const errorMessage = error?.message || error?.name || error?.toString() || 'Unknown error';
            const errorDetails = {
                message: errorMessage,
                name: error?.name,
                code: error?.$metadata?.httpStatusCode || error?.code,
                requestId: error?.$metadata?.requestId,
                awsError: error?.$fault,
                stack: error?.stack ? String(error.stack).substring(0, 500) : undefined // Limit stack trace length
            };
            
            // Convert error to safe string representation (avoid circular JSON)
            const safeErrorString = JSON.stringify(errorDetails, null, 2);
            LoggerUtil.error(`Raw SMS send failed`, safeErrorString);
            
            notificationLog.status = false;
            notificationLog.error = `${errorMessage} | Code: ${errorDetails.code} | RequestId: ${errorDetails.requestId || 'N/A'}`;
            await this.notificationServices.saveNotificationLogs(notificationLog);
            throw error;
        }
    }

    async sendRawSmsMessages(smsData) {
        const results = [];
        
        // Convert to array if not already an array
        const smsDataArray = Array.isArray(smsData) ? smsData : [smsData];
        
        for (const singleSmsData of smsDataArray) {
          try {
            // if (!singleSmsData.to || !this.isValidPhoneNumber(singleSmsData.to)) {
            //   throw new BadRequestException(ERROR_MESSAGES.INVALID_PHONE_NUMBER);
            // }
            
            if (!singleSmsData.body) {
              throw new BadRequestException("SMS body is required");
            }
            
            const result = await this.sendRawSms(singleSmsData);
            if(result?.$metadata?.httpStatusCode === 200 && result?.MessageId) {
              results.push({
                to: singleSmsData.to,
                status: 200,
                result: SUCCESS_MESSAGES.SMS_NOTIFICATION_SEND_SUCCESSFULLY,
                messageId: result.MessageId || `sms-${Date.now()}`
              });
            } else {
              results.push({
                to: singleSmsData.to,
                status: 400,
                error: `SMS not sent: ${JSON.stringify(result)}`
              });
            }
          }
          catch (error) {
            // Extract safe error details (avoid circular references)
            const errorMessage = error?.message || error?.name || error?.toString() || 'Unknown error';
            const errorDetails = {
              message: errorMessage,
              name: error?.name,
              code: error?.$metadata?.httpStatusCode || error?.code || error?.response?.status,
              requestId: error?.$metadata?.requestId,
              stack: error?.stack ? String(error.stack).substring(0, 500) : undefined
            };
            const safeErrorString = JSON.stringify(errorDetails, null, 2);
            
            LoggerUtil.error(ERROR_MESSAGES.SMS_NOTIFICATION_FAILED, safeErrorString);
            results.push({
              recipient: singleSmsData.to,
              status: 500,
              error: errorMessage
            });
          }
        }
        return results;
    }


    private async sendViaMsg91(notificationData) {
        console.log(notificationData, "msg91");
        
        // Validate required configuration
        if (!this.authKey) {
            throw new Error('MSG91_AUTH_KEY is not configured');
        }
        if (!this.msg91url) {
            throw new Error('MSG91_URL is not configured');
        }
        const templateId = this.configService.get('MSG91_DEFAULT_TEMPLATE_ID');
        if (!templateId) {
            throw new Error('MSG91_DEFAULT_TEMPLATE_ID is not configured');
        }
        
        LoggerUtil.log(`MSG91 Configuration - URL: ${this.msg91url}`);
        LoggerUtil.log(`MSG91 Configuration - Template ID: ${templateId}`);
        LoggerUtil.log(`MSG91 Configuration - Auth Key: ${this.authKey ? this.authKey.substring(0, 8) + '...' : 'NOT SET'}`);
        
        // For MSG91, map our variables to template variables
        // Template uses ##var1## for OTP, so we need to send var1
        const templateVariables: any = {};
        
        if (notificationData.replacements) {
            // Map OTP to var1 (as per your template: ##var1##)
            if (notificationData.replacements.OTP) {
                templateVariables.var = notificationData.replacements.OTP;
            }
            // If you need more variables in future, add them here:
            // templateVariables.var2 = notificationData.replacements.otpExpiry;
        }
        
        LoggerUtil.log(`MSG91 Template Variables: ${JSON.stringify(templateVariables, null, 2)}`);
        
        const recipients = [{
            mobiles: `91${notificationData.recipient}`,
            ...templateVariables
        }];
        
        const requestData = {
            template_id: templateId,
            recipients: recipients
        };
        LoggerUtil.log('MSG91 Request Data: ' + JSON.stringify(requestData, null, 2));
        
        try {
            const response = await axios.post(this.msg91url, requestData, {
                headers: {
                    "Content-Type": "application/json",
                    accept: "application/json",
                    authkey: this.authKey,
                },
                timeout: 30000 // 30 second timeout
            });
            
            LoggerUtil.log(SUCCESS_MESSAGES.SMS_NOTIFICATION_SEND_SUCCESSFULLY);
            LoggerUtil.log('MSG91 Response: ' + JSON.stringify(response.data, null, 2));
            return response;
        } catch (error) {
            // Extract safe error details (avoid circular references)
            const errorMessage = error?.message || error?.name || error?.toString() || 'Unknown error';
            const errorDetails = {
                message: errorMessage,
                name: error?.name,
                code: error?.response?.status || error?.code,
                responseData: error?.response?.data,
                stack: error?.stack ? String(error.stack).substring(0, 500) : undefined
            };
            const safeErrorString = JSON.stringify(errorDetails, null, 2);
            
            console.error('MSG91 API Error:', errorMessage);
            LoggerUtil.error('MSG91 API Error Details:', safeErrorString);
            
            if (error.response) {
                console.error('MSG91 Error Response Status:', error.response.status);
                console.error('MSG91 Error Response Data:', JSON.stringify(error.response.data, null, 2));
                LoggerUtil.error(`MSG91 API Error Response: Status ${error.response.status}, Data: ${JSON.stringify(error.response.data, null, 2)}`);
            }
            
            throw error;
        }
    }
}
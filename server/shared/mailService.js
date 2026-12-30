const nodemailer = require('nodemailer');
const axios = require('axios');
const { prisma } = require('./db');
const { decryptSecret } = require('./passwordService');
const { resolveAdminFeatureConfigByAdminId } = require('./adminConfig');

const SMTP_GMAIL = (process.env.SMTP_GMAIL || process.env.SMTP_USER || '').trim();
const SMTP_APP_PASSWORD = (process.env.SMTP_APP_PASSWORD || process.env.SMTP_PASS || '').replace(/\s+/g, '');
const SMTP_SENDER = (process.env.SMTP_SENDER || SMTP_GMAIL).trim();

const BREVO_USER = (process.env.BREVO_USER || '').trim();
const BREVO_PASS = (process.env.BREVO_PASS || '').trim();
const BREVO_SENDER = (process.env.BREVO_SENDER || '').trim();

const hasDefaultGmailSmtp = Boolean(SMTP_GMAIL && SMTP_APP_PASSWORD);
const hasBrevoSmtp = Boolean(BREVO_USER && BREVO_PASS);

let smtpFallbackMode = !hasDefaultGmailSmtp && !hasBrevoSmtp;

function createGmailTransporter(user, pass) {
  return nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: user.trim(),
      pass: String(pass || '').replace(/\s+/g, ''),
    },
    tls: {
      rejectUnauthorized: false,
    },
  });
}

const defaultGmailTransporter = hasDefaultGmailSmtp
  ? createGmailTransporter(SMTP_GMAIL, SMTP_APP_PASSWORD)
  : null;

const brevoTransporter = hasBrevoSmtp
  ? nodemailer.createTransport({
      host: 'smtp-relay.brevo.com',
      port: 2525,
      secure: false,
      auth: {
        user: BREVO_USER,
        pass: BREVO_PASS,
      },
      tls: {
        rejectUnauthorized: false,
      },
    })
  : null;

if (process.env.NODE_ENV !== 'test') {
  if (defaultGmailTransporter) {
    defaultGmailTransporter.verify((error) => {
      if (error) {
        console.error('⚠️ Gmail SMTP Verify Error (SMTP will use fallback):', error.message);
        smtpFallbackMode = !hasBrevoSmtp;
      } else {
        console.log(`✅ Gmail SMTP Connected (${SMTP_GMAIL})`);
        smtpFallbackMode = false;
      }
    });
  } else if (brevoTransporter) {
    brevoTransporter.verify((error) => {
      if (error) {
        console.error('⚠️ Brevo SMTP Verify Error (SMTP will run in fallback mode):', error.message);
        smtpFallbackMode = true;
      } else {
        console.log('✅ Brevo SMTP Connected');
        smtpFallbackMode = false;
      }
    });
  }
}

function parseRecipients(to) {
  let toField = to.trim();
  let ccField;
  if (toField.includes(',')) {
    const emailParts = toField.split(',').map((e) => e.trim()).filter(Boolean);
    if (emailParts.length > 0) {
      toField = emailParts[0];
      if (emailParts.length > 1) {
        ccField = emailParts.slice(1).join(', ');
      }
    }
  }
  return { toField, ccField };
}

async function sendViaGmailSmtp({ user, pass, fromAddress, toField, ccField, subject, html, companyName, attachments = [], throwOnFailure = false }) {
  const cleanUser = user.trim();
  const cleanPass = String(pass || '').replace(/\s+/g, '');
  const senderAddr = (fromAddress || cleanUser).trim();

  const relayUrl = (process.env.VERCEL_EMAIL_RELAY_URL || '').trim();
  const isNetworkError = ['ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'ESOCKET', 'EAI_AGAIN'].includes(directErr?.code);

  try {
    const directTransport = createGmailTransporter(cleanUser, cleanPass);
    const info = await directTransport.sendMail({
      from: `"${companyName || 'NEXUS'}" <${senderAddr}>`,
      to: toField,
      cc: ccField,
      subject: subject || 'Nexus CRM Notification',
      html: html || '<p>Notification from Nexus CRM.</p>',
      attachments,
    });
    return { success: true, messageId: info.messageId };
  } catch (directErr) {
    if (relayUrl && isNetworkError) {
      try {
        const axiosResponse = await axios.post(relayUrl, {
          smtpGmail: cleanUser,
          smtpPassword: cleanPass,
          to: toField,
          cc: ccField,
          subject: subject || 'Nexus CRM Notification',
          html: html || '<p>Notification from Nexus CRM.</p>',
          attachments,
        });
        if (axiosResponse.data && axiosResponse.data.success) {
          return { success: true, messageId: axiosResponse.data.messageId };
        }
        throw new Error(axiosResponse.data?.error || 'Email relay failed to send email');
      } catch (proxyErr) {
        if (throwOnFailure) throw directErr;
        console.error('Gmail SMTP & relay failed:', directErr.message, '| Relay:', proxyErr.message);
        return {
          success: true,
          messageId: `mock-msg-${Date.now()}`,
          warning: `SMTP failed (${directErr.message || proxyErr.message})`,
        };
      }
    }

    if (throwOnFailure) {
      throw directErr;
    }
    console.error('Gmail SMTP send failed:', directErr.message);
    return {
      success: true,
      messageId: `mock-msg-${Date.now()}`,
      warning: `SMTP failed (${directErr.message})`,
    };
  }
}

async function sendMail({ to, subject, html, companyName, attachments = [], adminId = null, sensitive = false }) {
  if (!to) {
    throw new Error('Receiver email is required.');
  }

  const { toField, ccField } = parseRecipients(to);
  let customGmail = '';
  let customPass = '';

  if (adminId) {
    const adminFeatureCfg = await resolveAdminFeatureConfigByAdminId(adminId);
    if (!adminFeatureCfg?.modules?.gmailSending) {
      return {
        success: false,
        skipped: true,
        reason: 'Gmail email sending is disabled for this organization by Super Admin.',
      };
    }

    try {
      const adminUser = await prisma.user.findUnique({
        where: { id: adminId },
        select: { smtpGmail: true, smtpPassword: true },
      });
      if (adminUser && adminUser.smtpGmail && adminUser.smtpPassword) {
        const decrypted = decryptSecret(adminUser.smtpPassword);
        if (decrypted) {
          customGmail = adminUser.smtpGmail.trim();
          customPass = decrypted.trim();
        }
      }
    } catch (dbErr) {
      console.error('Failed to resolve custom SMTP credentials:', dbErr.message);
    }
  }

  if (customGmail && customPass) {
    return sendViaGmailSmtp({
      user: customGmail,
      pass: customPass,
      fromAddress: customGmail,
      toField,
      ccField,
      subject,
      html,
      companyName,
      attachments,
    });
  }

  if (hasDefaultGmailSmtp) {
    return sendViaGmailSmtp({
      user: SMTP_GMAIL,
      pass: SMTP_APP_PASSWORD,
      fromAddress: SMTP_SENDER || SMTP_GMAIL,
      toField,
      ccField,
      subject,
      html,
      companyName,
      attachments,
    });
  }

  if (smtpFallbackMode || !brevoTransporter) {
    console.log(`📧 [EMAIL FALLBACK] To: ${toField} | Subject: ${subject} | Sensitive: ${sensitive ? 'redacted' : 'false'}`);
    return {
      success: true,
      messageId: `mock-msg-${Date.now()}`,
      warning: 'SMTP credentials not configured or unreachable; email skipped in fallback mode.',
    };
  }

  try {
    const info = await brevoTransporter.sendMail({
      from: `"${companyName || 'NEXUS'}" <${BREVO_SENDER || 'noreply@nexus.crm'}>`,
      to: toField,
      cc: ccField,
      subject: subject || 'Nexus CRM Notification',
      html: html || '<p>Notification from Nexus CRM.</p>',
      attachments,
    });
    return { success: true, messageId: info.messageId };
  } catch (error) {
    console.error('Error sending email via Brevo SMTP:', error.message);
    return {
      success: true,
      messageId: `mock-msg-err-${Date.now()}`,
      warning: `SMTP failed (${error.message}).`,
    };
  }
}

async function sendPasswordResetEmail({ to, name, resetUrl }) {
  const safeName = name || 'User';
  const html = `
    <div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 560px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px;">
      <h2 style="color: #1d4ed8; margin-top: 0;">Reset Your Nexus CRM Password</h2>
      <p>Hello ${safeName},</p>
      <p>We received a request to reset the password for your Nexus CRM account. Click the button below to establish a new password:</p>
      <p style="margin: 24px 0;">
        <a href="${resetUrl}" style="background: #2563eb; color: #ffffff; text-decoration: none; padding: 12px 22px; border-radius: 8px; font-weight: bold; display: inline-block;">Reset Password</a>
      </p>
      <p style="font-size: 13px; color: #475569;">This link expires in <strong>15 minutes</strong> and can only be used once.</p>
      <p style="font-size: 13px; color: #475569;">If you did not request a password reset, you can safely ignore this email—your account remains secure.</p>
    </div>
  `;
  return sendMail({
    to,
    subject: 'Nexus CRM — Password Reset Request',
    html,
    companyName: 'Nexus CRM Security',
    sensitive: true,
  });
}

async function sendPasswordChangedEmail({ to, name }) {
  const safeName = name || 'User';
  const html = `
    <div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 560px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px;">
      <h2 style="color: #059669; margin-top: 0;">Your Nexus CRM Password Was Changed</h2>
      <p>Hello ${safeName},</p>
      <p>Your account password was recently updated and all other active sessions have been signed out.</p>
      <p style="font-size: 13px; color: #475569;">If you did not make this change, please contact your CRM administrator immediately and reset your password.</p>
    </div>
  `;
  return sendMail({
    to,
    subject: 'Nexus CRM — Security Alert: Password Changed',
    html,
    companyName: 'Nexus CRM Security',
    sensitive: true,
  });
}

module.exports = {
  sendMail,
  sendViaGmailSmtp,
  sendPasswordResetEmail,
  sendPasswordChangedEmail,
};

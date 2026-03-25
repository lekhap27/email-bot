const express = require('express');
const { google } = require('googleapis');
const Anthropic = require('@anthropic-ai/sdk');
const twilio = require('twilio');

const app = express();
const PORT = process.env.PORT || 8080;

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

const twilioClient = twilio(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN
);

const serviceAccountJson = JSON.parse(process.env.GMAIL_SERVICE_ACCOUNT_JSON);

const auth = new google.auth.GoogleAuth({
  credentials: serviceAccountJson,
  scopes: [
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/calendar.readonly',
  ],
  subject: process.env.USER_EMAIL,
});

const gmail = google.gmail({ version: 'v1', auth });
const calendar = google.calendar({ version: 'v3', auth });

async function analyzeEmailsAndSend() {
  try {
    const todayMeetings = await getTodaysMeetings();
    const unreadEmails = await getUnreadEmails();

    if (unreadEmails.length === 0) {
      await sendWhatsAppMessage('📧 Email Summary: No new emails today!');
      return;
    }

    const analyzedEmails = await Promise.all(
      unreadEmails.map((email) => analyzeEmailWithContext(email, todayMeetings))
    );

    const critical = analyzedEmails.filter((e) => e.criticality === 'critical');
    const normal = analyzedEmails.filter((e) => e.criticality === 'normal');
    const low = analyzedEmails.filter((e) => e.criticality === 'low');

    const summary = generateSummary(critical, normal, low, todayMeetings);
    await sendWhatsAppMessage(summary);
  } catch (error) {
    console.error('Error:', error);
    await sendWhatsAppMessage('⚠️ Email bot error: ' + error.message).catch(() => {});
  }
}

async function getTodaysMeetings() {
  try {
    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const endOfDay = new Date(startOfDay.getTime() + 24 * 60 * 60 * 1000);

    const response = await calendar.events.list({
      calendarId: 'primary',
      timeMin: startOfDay.toISOString(),
      timeMax: endOfDay.toISOString(),
      singleEvents: true,
      orderBy: 'startTime',
    });

    return response.data.items.map((event) => ({
      title: event.summary,
      time: event.start.dateTime || event.start.date,
    }));
  } catch (error) {
    return [];
  }
}

async function getUnreadEmails() {
  try {
    const response = await gmail.users.messages.list({
      userId: 'me',
      q: 'is:unread',
      maxResults: 20,
    });

    if (!response.data.messages) return [];

    const emails = await Promise.all(
      response.data.messages.map((msg) =>
        gmail.users.messages.get({ userId: 'me', id: msg.id, format: 'full' })
      )
    );

    return emails.map((email) => parseEmail(email.data));
  } catch (error) {
    return [];
  }
}

function parseEmail(message) {
  const headers = message.payload.headers;
  const getHeader = (name) => headers.find((h) => h.name === name)?.value || '';

  let body = '';
  if (message.payload.parts) {
    const textPart = message.payload.parts.find((p) => p.mimeType === 'text/plain');
    if (textPart && textPart.body.data) {
      body = Buffer.from(textPart.body.data, 'base64').toString();
    }
  } else if (message.payload.body?.data) {
    body = Buffer.from(message.payload.body.data, 'base64').toString();
  }

  return {
    from: getHeader('From'),
    subject: getHeader('Subject'),
    body: body.slice(0, 1000),
  };
}

async function analyzeEmailWithContext(email, todayMeetings) {
  try {
    let meetingContext = '';
    if (todayMeetings.length > 0) {
      meetingContext = '\n\nToday\'s meetings:\n' + 
        todayMeetings.map(m => `- ${m.title}`).join('\n');
    }

    const prompt = `Analyze this email. Respond ONLY with valid JSON:
Subject: ${email.subject}
From: ${email.from}
Body: ${email.body}${meetingContext}

Return ONLY this JSON:
{
  "criticality": "critical|normal|low",
  "summary": "1-2 sentence summary",
  "suggested_reply": "reply text or null"
}`;

    const response = await anthropic.messages.create({
      model: 'claude-opus-4-20250805',
      max_tokens: 300,
      messages: [{ role: 'user', content: prompt }],
    });

    let analysisText = response.content[0].text;
    const jsonMatch = analysisText.match(/\{[\s\S]*\}/);
    if (jsonMatch) analysisText = jsonMatch[0];

    const analysis = JSON.parse(analysisText);
    return { ...analysis };
  } catch (error) {
    return {
      criticality: 'normal',
      summary: email.subject,
      suggested_reply: null,
    };
  }
}

function generateSummary(critical, normal, low, meetings) {
  let summary = '📧 *Morning Email Summary*\n\n';

  if (meetings.length > 0) {
    summary += '📅 *Meetings:*\n';
    meetings.forEach((m) => (summary += `• ${m.title}\n`));
    summary += '\n';
  }

  if (critical.length > 0) {
    summary += `🚨 *Critical:*\n`;
    critical.forEach((e) => (summary += `• ${e.summary}\n`));
    summary += '\n';
  }

  if (normal.length > 0) {
    summary += `📌 *Normal:*\n`;
    normal.forEach((e) => (summary += `• ${e.summary}\n`));
  }

  return summary;
}

async function sendWhatsAppMessage(message) {
  await twilioClient.messages.create({
    from: `whatsapp:${process.env.TWILIO_WHATSAPP_FROM}`,
    to: `whatsapp:${process.env.TWILIO_WHATSAPP_TO}`,
    body: message,
  });
}

app.get('/run', async (req, res) => {
  await analyzeEmailsAndSend();
  res.json({ success: true });
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});

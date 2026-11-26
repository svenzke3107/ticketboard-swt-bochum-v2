'use strict';

const path = require('node:path');

module.exports = {
  PORT: Number(process.env.PORT) || 3000,
  // Hier liegen Datenbank und Screenshots. Dieser Ordner muss ins Backup.
  DATA_DIR: process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data'),
  // Nur auf "true" setzen, wenn die Seite über HTTPS ausgeliefert wird.
  COOKIE_SECURE: process.env.COOKIE_SECURE === 'true',
  SESSION_DAYS: 7,
  FRONTEND_DIR: path.join(__dirname, '..', '..', 'frontend'),
  MAX_SHOT_BYTES: 6 * 1024 * 1024,
  MAX_SHOTS_PER_TICKET: 20,

  // Öffentliche Adresse der Seite, z. B. https://tickets.example.de (ohne Schrägstrich am Ende).
  // Sie steckt in den Links der E-Mails. Für "Passwort vergessen" ist sie Pflicht.
  PROJECT_NAME: process.env.PROJECT_NAME || 'Ticketboard',
  BASE_URL: (process.env.BASE_URL || '').replace(/\/+$/, ''),
  TICKET_PREFIX: process.env.TICKET_PREFIX || 'WZ-',
  // Mails zu Einladung und "Passwort vergessen". Standard: aus, Einladungslinks gibt der Inhaber selbst weiter.
  ACCOUNT_MAILS: process.env.ACCOUNT_MAILS === 'true',
  // Mails bei "Abnahme" und "Ready for Deployment" werden gesendet, sobald SMTP eingerichtet ist.
  // Sie gehen erst nach dieser Wartezeit raus und nur, wenn das Ticket dann noch im Status steht
  // (so erzeugen versehentliche Klicks keine Mails).
  NOTIFY_DELAY_SECONDS: process.env.NOTIFY_DELAY_SECONDS === undefined ? 60 : Number(process.env.NOTIFY_DELAY_SECONDS),
  INVITE_HOURS: 7 * 24,
  RESET_HOURS: 1,

  // Mailversand per SMTP. Ohne SMTP_HOST werden keine Mails verschickt;
  // Einladungslinks erscheinen dann nur in der Oberfläche des Inhabers.
  SMTP: {
    host: process.env.SMTP_HOST || '',
    port: Number(process.env.SMTP_PORT) || 587,
    // true = verschlüsselt von Anfang an (meist Port 465); false = STARTTLS (meist Port 587)
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.MAIL_FROM || '',
    // Nur für Tests im eigenen Netz: erlaubt Versand ohne Verschlüsselung.
    allowInsecure: process.env.SMTP_ALLOW_INSECURE === 'true',
    timeoutMs: 15000,
  },
};

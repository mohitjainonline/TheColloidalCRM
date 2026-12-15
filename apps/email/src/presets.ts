/**
 * Mail providers the subscriber picks from (the settings are filled in for them). IMAP always over TLS (993); SMTP over
 * TLS (465) or STARTTLS with TLS required (587). "Other" = their own host and ports.
 * `help`: what the subscriber must do at the provider first (shown on the connect screen).
 */
export interface Preset { key: string; label: string; imap: { host: string; port: number }; smtp: { host: string; port: number }; help: string }

export const PRESETS: Preset[] = [
  { key: 'gmail', label: 'Gmail', imap: { host: 'imap.gmail.com', port: 993 }, smtp: { host: 'smtp.gmail.com', port: 465 },
    help: 'Turn on 2-Step Verification in your Google account, then make an App password (myaccount.google.com/apppasswords) and paste it here (not your normal password). IMAP must be on: Gmail → Settings → Forwarding and POP/IMAP.' },
  { key: 'google_workspace', label: 'Google Workspace (your domain on Gmail)', imap: { host: 'imap.gmail.com', port: 993 }, smtp: { host: 'smtp.gmail.com', port: 465 },
    help: 'Same as Gmail: 2-Step Verification, then an App password. If App passwords are hidden, your Workspace admin must allow them (Admin console → Security).' },
  { key: 'zoho', label: 'Zoho Mail', imap: { host: 'imap.zoho.in', port: 993 }, smtp: { host: 'smtp.zoho.in', port: 465 },
    help: 'Zoho Mail → Settings → Mail accounts → IMAP access: on. With 2-factor on, make an Application-specific password and paste it here. (Accounts outside India: change .in to .com under "Other".)' },
  { key: 'outlook', label: 'Outlook / Office 365', imap: { host: 'outlook.office365.com', port: 993 }, smtp: { host: 'smtp.office365.com', port: 587 },
    help: 'Use an App password if your account has 2-step verification. For Office 365 at work, your admin must allow IMAP and SMTP sign-in (SMTP AUTH) for the mailbox.' },
  { key: 'yahoo', label: 'Yahoo Mail', imap: { host: 'imap.mail.yahoo.com', port: 993 }, smtp: { host: 'smtp.mail.yahoo.com', port: 465 },
    help: 'Yahoo → Account security → Generate app password, and paste it here.' },
  { key: 'hostinger', label: 'Hostinger', imap: { host: 'imap.hostinger.com', port: 993 }, smtp: { host: 'smtp.hostinger.com', port: 465 },
    help: 'Use the email address and the password of the mailbox you made in hPanel → Emails.' },
  { key: 'godaddy', label: 'GoDaddy (Professional Email)', imap: { host: 'imap.secureserver.net', port: 993 }, smtp: { host: 'smtpout.secureserver.net', port: 465 },
    help: 'Use the email address and its password. (GoDaddy mail on Microsoft 365: choose Outlook / Office 365.)' },
  { key: 'other', label: 'Other (enter the settings)', imap: { host: '', port: 993 }, smtp: { host: '', port: 465 },
    help: 'Ask your email provider for the IMAP and SMTP server names. IMAP must use SSL/TLS (port 993); SMTP SSL/TLS (465) or STARTTLS (587).' }
];

export const presetOf = (key: string) => PRESETS.find((p) => p.key === key);

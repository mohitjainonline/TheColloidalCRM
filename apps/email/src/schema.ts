import { defineSchema } from '@crm/app-sdk';

/**
 * The Email app's data, for every engine (Postgres, MySQL or a Google Sheet). One store = one business.
 * Only an INDEX of the mail is kept (who, when, subject, a short snippet, attachment names): the full message and its
 * attachments stay on the business's own mail server and are read from there when someone opens them.
 */
export const schema = defineSchema('em_', [
  { version: 1, tables: {
    // the business's mailbox (one shared mailbox per business for now; owner_user_id is for personal mailboxes later)
    mailboxes: { key: 'id', columns: {
      id: 'uuid',
      email: 'text',
      display_name: { type: 'text', nullable: true },
      provider: 'text',                                      // a preset key (gmail, zoho, …) or "other"
      imap_host: 'text', imap_port: 'int', smtp_host: 'text', smtp_port: 'int',
      username: 'text',
      secret_sealed: 'text',                                 // the password, sealed by core's vault; never shown again
      owner_user_id: { type: 'text', nullable: true },        // null = the business's shared mailbox
      signature: { type: 'text', nullable: true },
      status: 'text',                                        // connected | error
      last_error: { type: 'text', nullable: true },
      sync_since: 'timestamp',                               // the first sync reads mail from this date on (90 days back)
      last_sync_at: { type: 'timestamp', nullable: true },
      created_by: { type: 'text', nullable: true },
      created_at: 'timestamp', updated_at: 'timestamp'
    } },
    folders: { key: 'id', columns: {
      id: 'uuid', mailbox_id: 'uuid', path: 'text', name: 'text',
      special_use: { type: 'text', nullable: true },          // \Inbox \Sent \Drafts \Trash \Junk \Archive
      uid_validity: { type: 'text', nullable: true },         // changes when the server renumbers the folder: then it is read again
      last_uid: 'int', total: 'int', unread: 'int',
      updated_at: 'timestamp'
    }, unique: [['mailbox_id', 'path']] },
    messages: { key: 'id', columns: {
      id: 'uuid', mailbox_id: 'uuid', folder: 'text', uid: 'int',
      message_id: { type: 'text', nullable: true },
      thread_id: 'uuid',
      in_reply_to: { type: 'text', nullable: true },
      refs: 'json',                                          // the References header (message ids)
      from_addr: { type: 'text', nullable: true }, from_name: { type: 'text', nullable: true },
      to_addrs: 'json', cc_addrs: 'json',                    // [{address, name}]
      subject: 'text', date: 'timestamp',
      seen: 'bool', flagged: 'bool',
      snippet: 'text',
      attachments: 'json',                                   // [{part, filename, size, type}] (names only; content on the server)
      outgoing: 'bool',                                      // sent from One (or found in Sent)
      created_at: 'timestamp'
    }, unique: [['mailbox_id', 'folder', 'uid']], index: [['thread_id'], ['mailbox_id', 'message_id'], ['mailbox_id', 'folder', 'date']] },
    threads: { key: 'id', columns: {
      id: 'uuid', mailbox_id: 'uuid',
      subject: 'text',
      last_date: 'timestamp',
      message_count: 'int', unread_count: 'int',
      folders: 'json',                                       // folders its messages are in (INBOX, Sent, …)
      participants: 'json',                                  // email addresses (lower case), not the mailbox's own
      customer_ids: 'json',                                  // customers whose email (or a contact's) is a participant
      assigned_user_id: { type: 'text', nullable: true },     // given to a person by the owner / admin
      private: 'bool',                                       // only the owner (and those given "private threads") see it
      starred: 'bool',
      labels: 'json',
      snippet: 'text',
      last_from: { type: 'text', nullable: true },
      created_at: 'timestamp', updated_at: 'timestamp'
    }, index: [['mailbox_id', 'last_date']] },
    templates: { key: 'id', columns: {
      id: 'uuid', name: 'text', subject: 'text', body: 'text',
      created_by: { type: 'text', nullable: true },
      created_at: 'timestamp', updated_at: 'timestamp'
    } },
    // a mail to send later: the full message is kept until it is sent, then removed
    scheduled: { key: 'id', columns: {
      id: 'uuid', mailbox_id: 'uuid',
      send_at: 'timestamp',
      payload: 'json',                                       // what to send (addresses, subject, text, thread), no attachments
      status: 'text',                                        // pending | sent | failed | cancelled
      error: { type: 'text', nullable: true },
      created_by: { type: 'text', nullable: true },
      created_at: 'timestamp', sent_at: { type: 'timestamp', nullable: true }
    }, index: [['status', 'send_at']] }
  } },
  // a lead's mail (Leads app, 2026-12-17): the lead a thread belongs to ("Lead: …" in the mailbox)
  { version: 2, addColumns: { threads: { lead_id: { type: 'uuid', nullable: true }, lead_name: { type: 'text', nullable: true } } } }
]);

'use client';
import { NeedsApp, PageHead, useWorkspace } from '../../ui';
import { WebhooksPanel } from '../integrations/panels';

export default function Tools() {
  const { refresh } = useWorkspace();
  return (<><PageHead title="Connected tools" sub="Send your orders, invoices and payments to other tools such as Zapier, Make, n8n or your own server." />
    <NeedsApp slug="webhooks"><WebhooksPanel onChange={refresh} /></NeedsApp></>);
}

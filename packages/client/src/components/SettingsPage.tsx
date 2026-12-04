import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router';
import { BarChart, Bot, Key, Shield, User } from './Icons.js';
import { PermissionHistory } from './PermissionHistory.js';
import { AgentTab } from './settings/AgentTab.js';
import { KeysTab } from './settings/KeysTab.js';
import { PolicyTab } from './settings/PolicyTab.js';
import { ProfileTab } from './settings/ProfileTab.js';
import { SecurityTab } from './settings/SecurityTab.js';
import { UsageTab } from './settings/UsageTab.js';
import { type PageTab, TabbedPage } from './TabbedPage.js';

type Tab = 'profile' | 'security' | 'agent' | 'keys' | 'usage' | 'policy' | 'history';

export function SettingsPage() {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();

  const tabs: PageTab<Tab>[] = [
    { id: 'profile', label: t('settings.tabProfile'), icon: User },
    { id: 'security', label: t('settings.tabSecurity'), icon: Key },
    { id: 'agent', label: t('settings.tabAgent'), icon: Bot },
    { id: 'keys', label: t('settings.tabKeys'), icon: Key },
    { id: 'usage', label: t('settings.tabUsage'), icon: BarChart },
    { id: 'policy', label: t('settings.tabPolicy'), icon: Shield },
    { id: 'history', label: t('settings.tabHistory'), icon: Shield },
  ];

  const tab = tabs.find((item) => item.id === params.get('tab'))?.id ?? 'profile';
  return (
    <TabbedPage
      title={t('settings.title')}
      tabs={tabs}
      activeTab={tab}
      onTabChange={(next) => setParams(next === 'profile' ? {} : { tab: next })}
      contentClassName="max-w-xl"
    >
      {tab === 'profile' && <ProfileTab />}
      {tab === 'security' && <SecurityTab />}
      {tab === 'agent' && <AgentTab />}
      {tab === 'keys' && <KeysTab />}
      {tab === 'usage' && <UsageTab />}
      {tab === 'policy' && <PolicyTab />}
      {tab === 'history' && <PermissionHistory />}
    </TabbedPage>
  );
}

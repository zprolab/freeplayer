// Window chrome / platform port: appearance, onboarding, login item.
import { platformClient } from './client';

export const shell = {
  platform: (): Promise<unknown> => platformClient.invoke('getPlatform'),
  setAppearance: (dark: boolean): Promise<unknown> => platformClient.invoke('setAppearance', dark),
  finishOnboarding: (): Promise<unknown> => platformClient.invoke('finishOnboarding'),
  loginItem: (): Promise<unknown> => platformClient.invoke('getLoginItemSettings'),
  setLoginItem: (data: { openAtLogin?: boolean; openAsHidden?: boolean }): Promise<unknown> =>
    platformClient.invoke('setLoginItemSettings', data),
};

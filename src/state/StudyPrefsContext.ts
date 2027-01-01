import { createContext } from 'react';
import type { StudyPrefsBinding } from '../lib/studyPrefs';

// 独立面板不必引入整个工作台、数据库和课程资源。
export const StudyPrefsContext = createContext<StudyPrefsBinding | undefined>(undefined);

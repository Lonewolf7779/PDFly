import { config } from './config';
import { JobQueue } from './utils/jobQueue';

export const pdfJobs = new JobQueue(config.maxConcurrentJobs, config.maxQueuedJobs);

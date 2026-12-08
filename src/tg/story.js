import { postChannelStory } from './userbot.js';

/**
 * Publishes an image/video story as TG_STORY_CHANNEL through MTProto.
 * The bot-token Bot API story method targets managed business accounts, not channel stories.
 */
export async function postStory({ mediaPath, caption = '' }) {
  const channel = process.env.TG_STORY_CHANNEL;
  if (!channel) throw new Error('TG_STORY_CHANNEL is required to publish a Telegram channel story');
  return postChannelStory(channel,mediaPath,caption);
}

export const TELEGRAM_STORY_LIMIT_NOTE = 'Posting as a channel requires the userbot account to be a channel administrator with post_stories rights and the channel to have enough boosts for an available story slot.';

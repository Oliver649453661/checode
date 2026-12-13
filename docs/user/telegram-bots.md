# Telegram bots

A bot links one private Telegram conversation to one existing CheCode thread on one server. Messages sent to the bot enter that thread's normal queue. Only replies to those Telegram messages are sent back. The model, permissions and approval rules come from the bound thread.

## Pair a bot

1. On the server that owns the thread, provide a bot token through `CHECODE_TELEGRAM_BOT_TOKEN`. For more than one bot, use distinct names such as `CHECODE_TELEGRAM_BOT_TOKEN_PERSONAL`. Supply these through the server's normal private service environment. The settings form takes the **variable name**.
2. Open **Settings → Labs → Telegram bots → Manage bots** in the desktop or web client. Select the machine and thread. To give the bot a fixed model and reasoning configuration, select **Keep this thread's current model and reasoning settings for the bot**.
3. Select **Create pairing link**, open the link yourself in a private chat with the bot and press **Start**. The link is single-use and expires after ten minutes. **Refresh bots** shows the pairing state.

You need access-management and thread read/operate permissions on the selected machine. A running bot uses Telegram long polling, so only one server or service should use its token at a time. A server with no configured bots makes no Telegram requests.

## Use or disconnect

Send text to queue a turn. `/status` shows the bound thread and model. CheCode delivers the answer in chunks when the run ends. When the thread needs input or approval, the bot notifies you and the original request remains available in CheCode.

You can also send a photo or document in the paired private chat. Add a caption to tell the agent what to do. CheCode accepts documents up to 20 MiB and images up to 10 MiB. Each attachment goes through the bound thread’s normal upload and permission checks.

To send a local file back to Telegram, open **Manage bots**, choose a file on the paired bot and confirm **Send file**. Check the bot name before you send. Changing or ending the pairing invalidates the pending send. The bot does not automatically forward files mentioned by the agent.

Send `/unlink` to end the private-chat pairing. **Disconnect** in CheCode stops the worker, removes the binding and discards its pending Telegram replies. The CheCode thread and its history remain available. To move a paired bot to another thread, disconnect it first.

The server saves the user binding, update offset and pending reply progress in its private state. A retried update reuses its CheCode command ID. As with other Telegram bots, a crash after Telegram accepts a reply chunk but before the local acknowledgement is saved can repeat that chunk.

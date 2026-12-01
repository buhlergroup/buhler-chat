"use client";

import {
  ChatDocumentModel,
  ChatMessageModel,
} from "@/features/chat-page/chat-services/models";
import { ChatMessageArea } from "@/features/ui/chat/chat-message-area/chat-message-area";
import ChatMessageContainer from "@/features/ui/chat/chat-message-area/chat-message-container";
import ChatMessageContentArea from "@/features/ui/chat/chat-message-area/chat-message-content";
import MessageContent from "../chat-page/message-content";
import { stripExtensionKeyPrefix } from "../chat-page/tool-display-name";
import { markText } from "@/features/common/provenance/text-provenance-marker";
import { shouldMarkAnswer, type TextProvenanceSettings } from "@/features/common/provenance/text-provenance-policy";

interface ReportingChatPageProps {
  messages: Array<ChatMessageModel>;
  chatDocuments: Array<ChatDocumentModel>;
  /** The AI provenance marker settings. Absent: no message gets the marker. */
  provenance?: TextProvenanceSettings | null;
}

export default function ReportingChatPage(props: ReportingChatPageProps) {
  return (
    <main className="flex flex-1 relative flex-col">
      <ChatMessageContainer>
        <ChatMessageContentArea>
          {props.messages.map((message) => {
            // An AI answer is shown and copied with the provenance marker.
            const marked = shouldMarkAnswer(
              props.provenance,
              message.role,
              message.model,
              message.appMessage === true,
            );
            const content = marked ? markText(message.content) : message.content;
            return (
              <ChatMessageArea
                key={message.id}
                profileName={
                  message.role === "tool"
                    ? stripExtensionKeyPrefix(message.name)
                    : message.name
                }
                role={message.role}
                onCopy={() => {
                  navigator.clipboard.writeText(content);
                }}
                profilePicture={
                  message.role === "assistant" ? "/ai-icon.png" : undefined
                }
              >
                <MessageContent message={marked ? { ...message, content } : message} />
              </ChatMessageArea>
            );
          })}
        </ChatMessageContentArea>
      </ChatMessageContainer>
    </main>
  );
}

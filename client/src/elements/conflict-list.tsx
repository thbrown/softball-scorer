import React from 'react';

const MAX_ITEMS = 10;

/** What the user is told after a sync where someone else had changed the same things */
export default function ConflictList({ messages }: { messages: string[] }) {
  return (
    <div id="sync-conflicts">
      <div>Someone else made changes to the same things as you:</div>
      <ul style={{ paddingLeft: '20px', textAlign: 'left' }}>
        {messages.slice(0, MAX_ITEMS).map((message) => (
          <li key={message} style={{ marginBottom: '8px' }}>
            {message}
          </li>
        ))}
        {messages.length > MAX_ITEMS && (
          <li>And {messages.length - MAX_ITEMS} more</li>
        )}
      </ul>
    </div>
  );
}

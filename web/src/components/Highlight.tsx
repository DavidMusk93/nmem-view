// Marks the search term inside list text so the reader can see why a memory
// matched (BM25 found it server-side; this is purely presentational).
import React from 'react';

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const Highlight: React.FC<{ text: string; query: string }> = ({ text, query }) => {
  const needle = query.trim();
  if (needle.length === 0) return <>{text}</>;
  const parts = text.split(new RegExp(`(${escapeRegExp(needle)})`, 'ig'));
  const lower = needle.toLowerCase();
  return (
    <>
      {parts.map((part, index) =>
        part.toLowerCase() === lower ? <mark key={index}>{part}</mark> : <React.Fragment key={index}>{part}</React.Fragment>,
      )}
    </>
  );
};

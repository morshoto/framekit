export function YouTubeEmbed({ id, title }: { id: string; title: string }) {
  if (!/^[\w-]{11}$/.test(id) || !title.trim()) throw new Error('Invalid YouTube embed');
  return <iframe title={title} src={`https://www.youtube-nocookie.com/embed/${id}`} loading="lazy" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowFullScreen style={{ width: '100%', aspectRatio: '16 / 9', border: 0 }} />;
}

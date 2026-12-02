import project from '../project.json';
export default function Home() {
  return <main><p>{project.name}</p><h1>Ready to build.</h1></main>;
}

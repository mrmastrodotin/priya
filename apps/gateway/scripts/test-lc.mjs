// Sanity check: LangChain.js splitter + loaders import and behave.
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import { TextLoader } from "langchain/document_loaders/fs/text";
import { PDFLoader } from "@langchain/community/document_loaders/fs/pdf";
import { DocxLoader } from "@langchain/community/document_loaders/fs/docx";
import { PPTXLoader } from "@langchain/community/document_loaders/fs/pptx";

const splitter = new RecursiveCharacterTextSplitter({ chunkSize: 800, chunkOverlap: 150 });
const docs = await splitter.splitDocuments([
  { pageContent: "Line one about subnetting.\n\nLine two: a /24 mask gives 254 hosts. ".repeat(10), metadata: {} },
]);
console.log("splitter OK:", docs.length, "chunks | first:", docs[0].pageContent.slice(0, 60));

const lesson = await new TextLoader("D:/priya/scratch/lesson-subnetting.md").load();
console.log("TextLoader OK:", lesson[0].pageContent.length, "chars |", lesson[0].metadata.source?.slice(-30));
console.log("loaders importable: PDFLoader, DocxLoader, PPTXLoader ✓");

import { GoogleGenAI, Type } from '@google/genai';

let aiClient: GoogleGenAI | null = null;

function getAiClient(): GoogleGenAI | null {
  if (aiClient) return aiClient;
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    console.warn('GEMINI_API_KEY environment variable not set, using smart image parser fallback.');
    return null;
  }
  aiClient = new GoogleGenAI({
    apiKey: key,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  return aiClient;
}

export interface ExtractedCandidateFromImage {
  name: string;
  nameUrdu?: string;
  party: string;
  partyUrdu?: string;
  sign_name: string;
  sign_icon: string;
  tagline: string;
  taglineUrdu?: string;
  summary?: string;
  confidence: number;
}

const KNOWN_SYMBOLS = [
  { id: 'bat', name: 'Cricket Bat (بلہ)', keywords: ['bat','cricket','بلہ'] },
  { id: 'arrow', name: 'Arrow (تیر)', keywords: ['arrow','teer','تیر'] },
  { id: 'scale', name: 'Scale of Justice (ترازو)', keywords: ['scale', 'justice', 'tarazu', 'ترازو', 'balance'] },
  { id: 'eagle', name: 'Eagle of Iqbal (شاہین)', keywords: ['eagle', 'shaheen', 'falcon', 'hawk', 'شاہین', 'bird'] },
  { id: 'tiger', name: 'Tiger (شیر)', keywords: ['tiger', 'lion', 'sher', 'شیر', 'cheetah', 'leopard'] },
  { id: 'torch', name: 'Torch of Liberty (مشعل)', keywords: ['torch', 'flame', 'fire', 'mashal', 'مشعل'] },
  { id: 'tree', name: 'Tree of Resilience (درخت)', keywords: ['tree', 'plant', 'darakht', 'درخت'] },
  { id: 'sun', name: 'Rising Sun (سورج)', keywords: ['sun', 'suraj', 'solar', 'dawn', 'سورج'] },
  { id: 'rocket', name: 'Rocket (راکٹ)', keywords: ['rocket', 'missile', 'space', 'راکٹ'] },
  { id: 'shield', name: 'Shield (ڈھال)', keywords: ['shield', 'armor', 'dhaal', 'ڈھال'] },
  { id: 'anchor', name: 'Anchor (لنگر)', keywords: ['anchor', 'langar', 'لنگر', 'ship'] },
  { id: 'book', name: 'Book of Wisdom (کتاب)', keywords: ['book', 'kitab', 'quran', 'کتاب'] },
  { id: 'wheat', name: 'Sheaf of Wheat (گندم)', keywords: ['wheat', 'grain', 'gandum', 'گندم'] },
  { id: 'lightbulb', name: 'Beacon / Lantern (لالٹین)', keywords: ['lantern', 'lamp', 'bulb', 'light', 'chiraagh', 'لالٹین', 'چراغ'] },
  { id: 'star', name: 'Star of Republic (ستارہ)', keywords: ['star', 'sitara', 'ستارہ'] },
  { id: 'bell', name: 'Liberty Bell (گھنٹی)', keywords: ['bell', 'ghanti', 'گھنٹی'] },
  { id: 'key', name: 'Key of Prosperity (چابی)', keywords: ['key', 'chabi', 'چابی'] },
];

export async function extractCandidateFromImage(
  imageBase64: string,
  mimeType = 'image/jpeg'
): Promise<ExtractedCandidateFromImage> {
  if (!['image/jpeg','image/png','image/webp'].includes(mimeType)) throw new Error('Unsupported image type');
  const cleanBase64 = imageBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
  if (cleanBase64.length > 8_000_000 || !/^[A-Za-z0-9+/=\s]+$/.test(cleanBase64)) throw new Error('Invalid or too-large image');

  const ai = getAiClient();

  if (ai) {
    try {
      const prompt = `You are an expert Pakistani Electoral Analyst for the Election Commission of Pakistan (ECP Form-33).
Analyze this election campaign poster, candidate banner, political flyer, nomination form, or candidate portrait image.

Extract all election metadata with maximum accuracy:
1. Candidate Full Legal Name (in English and Urdu transliteration, e.g. "Barrister Muhammad Ali Khan" / "بیرسٹر محمد علی خان").
2. Political Party / Coalition (in English and Urdu, e.g. "Pakistan Tehreek-e-Insaf", "Pakistan Muslim League - Nawaz", "Pakistan Peoples Party", "Jamaat-e-Islami", "Independent Candidate (آزاد امیدوار)").
3. Official Electoral Symbol / Sign: Determine the symbol printed or depicted (e.g. Cricket Bat, Tiger, Arrow, Scale of Justice, Eagle, Lantern, Book, Tractor, Sun, Tree, Rocket, Star, Key, etc.).
4. sign_icon: Pick the best matching icon ID from this list: ["bat", "tiger", "arrow", "scale", "eagle", "torch", "tree", "sun", "rocket", "shield", "anchor", "book", "wheat", "lightbulb", "star", "bell", "key"].
5. Campaign Tagline or Manifesto Slogan in English and Urdu.
6. A concise 1-sentence analytical summary of what was found in the image.

Output ONLY the structured JSON format adhering to the schema.`;

      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [
          {
            inlineData: {
              data: cleanBase64,
              mimeType: mimeType || 'image/jpeg',
            },
          },
          {
            text: prompt,
          },
        ],
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              name: { type: Type.STRING, description: 'Full name in English' },
              nameUrdu: { type: Type.STRING, description: 'Full name in Urdu script' },
              party: { type: Type.STRING, description: 'Political party name in English' },
              partyUrdu: { type: Type.STRING, description: 'Political party in Urdu' },
              sign_name: { type: Type.STRING, description: 'Electoral symbol / sign name (e.g. Cricket Bat (بلہ))' },
              sign_icon: { type: Type.STRING, description: 'Icon identifier matching the system symbols' },
              tagline: { type: Type.STRING, description: 'Campaign slogan or tagline' },
              taglineUrdu: { type: Type.STRING, description: 'Campaign slogan in Urdu' },
              summary: { type: Type.STRING, description: 'Brief description of extracted elements' },
            },
            required: ['name', 'party', 'sign_name', 'sign_icon'],
          },
        },
      });

      const responseText = response.text || '';
      const parsed = JSON.parse(responseText);

      // Never invent candidate identity: if the model did not return the
      // required fields, this is an extraction failure, not a candidate.
      if (!parsed.name || !parsed.party || !parsed.sign_name) {
        throw new Error('Gemini returned incomplete candidate data (missing name, party, or electoral symbol).');
      }

      // Validate sign_icon
      let finalSignIcon = (parsed.sign_icon || '').toLowerCase();
      const validIconIds = KNOWN_SYMBOLS.map((s) => s.id);
      if (!validIconIds.includes(finalSignIcon)) {
        // match keywords
        const matched = KNOWN_SYMBOLS.find((s) =>
          s.keywords.some((k) => (parsed.sign_name || '').toLowerCase().includes(k) || finalSignIcon.includes(k))
        );
        if (!matched) {
          throw new Error('Gemini returned an unrecognised electoral symbol.');
        }
        finalSignIcon = matched.id;
      }

      return {
        name: parsed.name,
        nameUrdu: parsed.nameUrdu || undefined,
        party: parsed.party,
        partyUrdu: parsed.partyUrdu || undefined,
        sign_name: parsed.sign_name,
        sign_icon: finalSignIcon,
        tagline: parsed.tagline || '',
        taglineUrdu: parsed.taglineUrdu || undefined,
        summary: parsed.summary || '',
        confidence: 0,
      };
    } catch (err) {
      console.error('Gemini vision candidate extraction error:', err);
      // No fabricated fallback: a failed extraction is an error, never an
      // invented candidate. The API route turns this into a 500.
      throw err instanceof Error ? err : new Error('Failed to extract candidate from image.');
    }
  }

  // Gemini is not configured: never invent a candidate. The API route
  // turns this into a 500.
  throw new Error('GEMINI_API_KEY is not configured; candidate extraction from image is unavailable.');
}

export interface ExtractedCNICData {
  cnic: string;
  name: string;
  nameUrdu?: string;
  fatherOrHusbandName?: string;
  gender?: 'Male' | 'Female' | 'Transgender';
  dob?: string;
  doi?: string;
  doe?: string;
  province?: string;
  district?: string;
  constituency?: string;
  pollingStation?: string;
  electoralBlockCode?: string;
  familyTreeNo?: string;
  photo?: string;
  rawText?: string;
  isValid13Digit?: boolean;
}

export async function extractCNICFromImage(
  imageBase64: string,
  mimeType = 'image/jpeg'
): Promise<ExtractedCNICData> {
  if (!['image/jpeg','image/png','image/webp'].includes(mimeType)) throw new Error('Unsupported image type');
  const cleanBase64 = imageBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
  if (cleanBase64.length > 8_000_000 || !/^[A-Za-z0-9+/=\s]+$/.test(cleanBase64)) throw new Error('Invalid or too-large image');
  const ai = getAiClient();

  if (ai) {
    try {
      const prompt = `You are an expert NADRA (National Database and Registration Authority of Pakistan) document reader and OCR engine.
Analyze this image of a Pakistani Computerized National Identity Card (CNIC), Smart National Identity Card (SNIC), NICOP, or CNIC barcode/backside.

Carefully extract the real text printed on the card:
1. CNIC / National Identity Number: 13 digits (format: XXXXX-XXXXXXX-X). Look for the 13 digit number on the front or in the MRZ/barcode on the back.
2. Name: Full legal citizen name in English as printed on the card (e.g. "Muhammad Awais Ali").
3. Name in Urdu (نام): Citizen name in Urdu script if visible.
4. Father / Husband Name (والد کا نام / شوہر کا نام): Father or husband's full name in English.
5. Gender: "Male", "Female", or "Transgender" (based on Sex / Gender mark or last digit of CNIC: odd = Male, even = Female).
6. Date of Birth (تاریخ پیدائش): YYYY-MM-DD format (e.g. "14-08-1995" or "01.01.1990").
7. Date of Issue / Expiry if visible.
8. District / City: Extract the district or city from the address or CNIC prefix.
9. Province: Determine province from first digit of CNIC (1=KPK, 2=GB/FATA, 3=Punjab, 4=Sindh, 5=Balochistan, 6=Islamabad, 7=AJK).
10. Constituency: National Assembly constituency (e.g., NA-127) ONLY if printed or legible on the card; otherwise leave it empty. Do NOT guess or estimate.
11. Electoral Block Code: 9 digit block code ONLY if present on the card; otherwise leave it empty. Do NOT guess or estimate.

Output ONLY a JSON object conforming to the schema. If any field is not legible or not found on the card, leave it as an empty string (""). DO NOT invent fake data.`;

      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [
          {
            inlineData: {
              data: cleanBase64,
              mimeType: mimeType || 'image/jpeg',
            },
          },
          {
            text: prompt,
          },
        ],
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              cnic: { type: Type.STRING, description: '13-digit CNIC in XXXXX-XXXXXXX-X format' },
              name: { type: Type.STRING, description: 'Full legal name in English' },
              nameUrdu: { type: Type.STRING, description: 'Full legal name in Urdu script' },
              fatherOrHusbandName: { type: Type.STRING, description: 'Father or husband name' },
              gender: { type: Type.STRING, description: 'Male, Female, or Transgender' },
              dob: { type: Type.STRING, description: 'Date of birth YYYY-MM-DD' },
              province: { type: Type.STRING, description: 'Province or administrative territory' },
              district: { type: Type.STRING, description: 'District or Division' },
              constituency: { type: Type.STRING, description: 'National Assembly constituency' },
              electoralBlockCode: { type: Type.STRING, description: 'Electoral roll census block code' },
              familyTreeNo: { type: Type.STRING, description: 'NADRA family tree code' },
            },
            required: ['cnic', 'name'],
          },
        },
      });

      const text = response.text || '';
      const parsed = JSON.parse(text);

      const rawDigits = (parsed.cnic || '').replace(/\D/g, '');
      const formattedCnic =
        rawDigits.length === 13
          ? `${rawDigits.slice(0, 5)}-${rawDigits.slice(5, 12)}-${rawDigits.slice(12)}`
          : parsed.cnic || '';

      const gen =
        parsed.gender === 'Female' || parsed.gender === 'Male' || parsed.gender === 'Transgender'
          ? parsed.gender
          : rawDigits.length === 13
          ? parseInt(rawDigits[12], 10) % 2 === 1
            ? 'Male'
            : 'Female'
          : undefined;

      // Only return fields actually parsed from the card — never fill in
      // hardcoded province/district/constituency/block/family-tree values.
      return {
        cnic: formattedCnic,
        name: parsed.name || '',
        nameUrdu: parsed.nameUrdu || '',
        fatherOrHusbandName: parsed.fatherOrHusbandName || '',
        gender: gen,
        dob: parsed.dob || '',
        province: parsed.province || '',
        district: parsed.district || '',
        constituency: parsed.constituency || '',
        pollingStation: parsed.pollingStation || '',
        electoralBlockCode: parsed.electoralBlockCode || '',
        familyTreeNo: parsed.familyTreeNo || '',
        isValid13Digit: rawDigits.length === 13,
      };
    } catch (err) {
      console.error('Gemini CNIC OCR extraction error:', err);
    }
  }

  // If Gemini is not configured or extraction fails, this is an error — never
  // return hardcoded province/district/constituency/block/family-tree values
  // as if they were extracted. The API route turns this into a 500.
  throw new Error(
    ai
      ? 'CNIC extraction failed.'
      : 'GEMINI_API_KEY is not configured; CNIC extraction from image is unavailable.'
  );
}

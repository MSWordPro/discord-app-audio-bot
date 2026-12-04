using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace AudioCapture
{
    // Just enough JSON for the helper's stdout protocol. .NET Framework 4.8 has
    // no System.Text.Json, and the package would add ~1 MB of DLLs to a helper
    // that is otherwise ~60 KB.
    static class Json
    {
        public static string Str(string? s)
        {
            if (s == null) return "null";
            var sb = new StringBuilder(s.Length + 2).Append('"');
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                        else sb.Append(c);
                        break;
                }
            }
            return sb.Append('"').ToString();
        }

        static string Value(object? v) => v switch
        {
            null => "null",
            string s => Str(s),
            bool b => b ? "true" : "false",
            int i => i.ToString(CultureInfo.InvariantCulture),
            uint u => u.ToString(CultureInfo.InvariantCulture),
            long l => l.ToString(CultureInfo.InvariantCulture),
            _ => Str(Convert.ToString(v, CultureInfo.InvariantCulture)),
        };

        public static string Obj(params (string key, object? value)[] fields)
        {
            var sb = new StringBuilder("{");
            for (int i = 0; i < fields.Length; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append(Str(fields[i].key)).Append(':').Append(Value(fields[i].value));
            }
            return sb.Append('}').ToString();
        }

        public static string Arr(IEnumerable<string> rawItems) => "[" + string.Join(",", rawItems) + "]";

        public static string Map(IDictionary<string, string> map)
        {
            var parts = new List<string>();
            foreach (var kv in map) parts.Add(Str(kv.Key) + ":" + Str(kv.Value));
            return "{" + string.Join(",", parts) + "}";
        }

        /// <summary>Parses a JSON array of strings (the icons request).</summary>
        public static string[] ParseStringArray(string text)
        {
            var list = new List<string>();
            int i = 0;
            Skip(text, ref i);
            Expect(text, ref i, '[');
            Skip(text, ref i);
            if (i < text.Length && text[i] == ']') return list.ToArray();
            while (true)
            {
                Skip(text, ref i);
                list.Add(ReadString(text, ref i));
                Skip(text, ref i);
                if (i < text.Length && text[i] == ',') { i++; continue; }
                Expect(text, ref i, ']');
                return list.ToArray();
            }
        }

        static void Skip(string t, ref int i) { while (i < t.Length && char.IsWhiteSpace(t[i])) i++; }

        static void Expect(string t, ref int i, char c)
        {
            if (i >= t.Length || t[i] != c) throw new FormatException($"expected '{c}' at {i}");
            i++;
        }

        static string ReadString(string t, ref int i)
        {
            Expect(t, ref i, '"');
            var sb = new StringBuilder();
            while (i < t.Length)
            {
                char c = t[i++];
                if (c == '"') return sb.ToString();
                if (c != '\\') { sb.Append(c); continue; }
                if (i >= t.Length) break;
                char e = t[i++];
                switch (e)
                {
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'u':
                        sb.Append((char)int.Parse(t.Substring(i, 4), NumberStyles.HexNumber));
                        i += 4;
                        break;
                    default: sb.Append(e); break; // \" \\ \/
                }
            }
            throw new FormatException("unterminated string");
        }
    }
}

import { useLocalSearchParams } from "expo-router";
import { ContactForm, type ContactFormPrefill } from "@/components/ContactForm";

export default function NewContactScreen() {
  // Optional prefill, e.g. from Quick Add's "More fields"
  const prefill = useLocalSearchParams<ContactFormPrefill>();
  return <ContactForm mode="create" prefill={prefill} />;
}

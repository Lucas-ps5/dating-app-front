import { useQuery } from "@tanstack/react-query";
import { Likes } from "@/api/matches";

export const useListSentLikes = () => {
  return useQuery({
    queryKey: ["sent-likes"],
    queryFn: async () => {
      const { data, error } = await Likes.listSentLikes({});

      if (error) throw new Error("Error fetching sent likes");

      return data;
    },
  });
};
